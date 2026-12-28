import { useEffect, useState } from "react";
import type { AgentAccessSnapshot } from "@pwrgit/shared";
import { CopyButton } from "../../lib/CopyButton";
import { copyText } from "../../lib/copyText";
import { dispatch, subscribe } from "../../lib/pwrgit";
import { SettingsSection } from "./SettingsLayout";
import { SettingsSwitch } from "./SettingsSwitch";

export function connectionRecipes(executable: string, platform: string) {
  const path = "'" + executable.replaceAll("'", platform === "win32" ? "''" : "'\\''") + "'";
  return [
    { name: "Claude Code", command: `claude mcp add --scope user --transport stdio pwrgit -- ${path}` },
    { name: "Codex CLI", command: `codex mcp add pwrgit -- ${path}` }
  ];
}
export function AgentAccessSection() {
  const [snapshot, setSnapshot] = useState<AgentAccessSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [credential, setCredential] = useState<{ token: string; expiresAt: string; inputId: string } | null>(null);
  useEffect(() => {
    let changed = false;
    const stop = subscribe("agentAccess:changed", next => { changed = true; setSnapshot(next); });
    void dispatch("agentAccess:read", undefined).then(result => {
      if (changed) return;
      if (result.ok) setSnapshot(result.value);
      else setError(result.error.message);
    });
    return () => { changed = true; stop(); };
  }, []);
  useEffect(() => { if (!snapshot?.listening) setCredential(null); }, [snapshot?.listening]);
  const toggle = async (enabled: boolean) => {
    if (busy) return;
    setBusy(true); setError(null); setCredential(null);
    try {
      const result = await dispatch("agentAccess:setEnabled", { enabled });
      if (result.ok) setSnapshot(result.value);
      else setError(result.error.message);
    } catch { setError("Couldn’t change agent access."); }
    finally { setBusy(false); }
  };
  const bootstrap = async () => {
    if (busy) return;
    setBusy(true); setError(null); setCredential(null);
    try {
      const result = await dispatch("agentAccess:bootstrapHttp", undefined);
      if (result.ok) setCredential({ ...result.value, inputId: "pwrgit-mcp-" + crypto.randomUUID() });
      else setError(result.error.message);
    } catch { setError("Couldn’t create a credential."); }
    finally { setBusy(false); }
  };
  const config = credential && snapshot ? JSON.stringify({
    inputs: [{ id: credential.inputId, type: "promptString", description: "PwrGit Session credential", password: true }],
    servers: { pwrgit: { type: "http", url: snapshot.mcpUrl, headers: { Authorization: `Bearer \u0024{input:${credential.inputId}}` } } }
  }, null, 2) : null;
  return <>
    <SettingsSection title="Agent access"
      {...(snapshot?.enabled && !snapshot.listening ? { chip: "Not running", chipKind: "warn" as const } : {})}>
      <div className="agent-access-toggle">
        <div className="agent-access-toggle__copy">
          <b>Allow local agents</b>
          <span>Turning this off disconnects every agent. Roles are kept.</span>
        </div>
        <SettingsSwitch checked={snapshot?.enabled === true} disabled={snapshot === null || busy}
          label="Allow local agents" onChange={value => void toggle(value)} />
      </div>
      {snapshot?.error || error ? <p className="settings-field__error" role="alert">{error ?? snapshot?.error}</p> : null}
    </SettingsSection>
    <SettingsSection title="Connect an agent"
      description="Agents added this way connect without asking you. They can read, open, clone and fork repositories.">
      {snapshot?.listening ? <>
        {connectionRecipes(snapshot.executable, snapshot.platform).map(recipe => <div className="agent-connect-recipe" key={recipe.name}>
          <b>{recipe.name}</b><pre className="selectable">{recipe.command}</pre>
          <CopyButton ariaLabel={`Copy command: ${recipe.name}`} className="settings-button" copy={() => copyText(recipe.command)} label="Copy command" />
        </div>)}
        <p className="settings-empty">To allow reading only, add <code>--role builtin.local-reader</code> to the command.</p>
      </> : <p className="settings-empty">Allow local agents to see the commands.</p>}
    </SettingsSection>
    <SettingsSection title="Connect over HTTP"
      description="Each connection asks for your approval first.">
      <button className="settings-button" type="button" disabled={!snapshot?.listening || busy} onClick={() => void bootstrap()}>Create credential…</button>
      {credential && config ? <div className="agent-connect-recipe">
        <p>Connect by {new Date(credential.expiresAt).toLocaleTimeString()}. The credential works for one connection.</p>
        <label>Credential<input className="settings-input selectable" type="password" readOnly value={credential.token} autoComplete="off" /></label>
        <CopyButton className="settings-button" copy={() => copyText(credential.token)} label="Copy credential" />
        <p>Add this to <code>mcp.json</code>. VS Code asks for the credential when it connects.</p>
        <pre className="selectable">{config}</pre>
        <CopyButton className="settings-button" copy={() => copyText(config)} label="Copy configuration" />
      </div> : null}
    </SettingsSection>
  </>;
}
