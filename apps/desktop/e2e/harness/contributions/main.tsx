import { createRoot } from "react-dom/client";
import { ContributionsWindow } from "../../../src/renderer/src/features/contributions/ContributionsWindow";
import { contributionLedgerFixture } from "../../../src/renderer/src/features/contributions/contribution-fixture";
import "../../../src/renderer/src/styles/app.css";

const query = new URLSearchParams(location.search);
const state = query.has("sso")
  ? "partial"
  : query.has("rate")
    ? "rate-limited"
    : query.has("collecting")
      ? "collecting"
      : "complete";
const fixture = contributionLedgerFixture(state);
const enterpriseHost = "github.forge-demo.test";
const enterprise = {
  ...contributionLedgerFixture(),
  identity: { id: "DEMO_U2", login: "demo-engineer", host: enterpriseHost },
  records: []
};
document.documentElement.dataset["platform"] = "darwin";
if (query.has("light")) document.documentElement.dataset["theme"] = "light";
Object.assign(window, {
  pwrgit: {
    platform: "darwin",
    on: () => () => {},
    dispatch: async (name: string, request?: { host?: string }) => {
      const ledger = request?.host === enterpriseHost ? enterprise : fixture;
      if (name === "contribution:ledger-sync" && state === "collecting")
        return new Promise(() => {});
      return {
        ok: true,
        value:
          name === "profile:list"
            ? { profiles: [{ id: "demo-profile", name: "Work" }] }
            : name === "forge:hosts"
              ? {
                  hosts: [
                    {
                      kind: "github",
                      host: "github.com",
                      enabled: true,
                      account: "demo-user"
                    },
                    {
                      kind: "github",
                      host: enterpriseHost,
                      enabled: true,
                      account: "demo-engineer"
                    }
                  ]
                }
              : name === "contribution:ledger-hosts"
                ? []
                : name === "contribution:ledger-verify"
                  ? { identity: ledger.identity, ledger }
                  : name.startsWith("contribution:ledger-")
                    ? ledger
                    : null
      };
    }
  }
});
createRoot(document.getElementById("root")!).render(
  <ContributionsWindow profileId="demo-profile" />
);
