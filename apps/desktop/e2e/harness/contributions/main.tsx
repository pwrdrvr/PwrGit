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
const baseFixture = contributionLedgerFixture(state);
const fixture = query.has("lines")
  ? {
      ...baseFixture,
      records: baseFixture.records.map((record, index) => {
        const day = record.mergedAt?.slice(0, 10) ?? "";
        // Contrived data matching tall recent days beside a shorter Today bar,
        // plus an optional giant spike when `?cut` is set.
        const isToday = day === "2026-10-11";
        const isRecentPeak =
          day === "2026-10-08" || day === "2026-10-09" || day === "2026-10-10";
        const isGiant = query.has("cut") && day === "2026-09-25" && index % 4 === 0;
        const additions = isGiant
          ? 240_000
          : isToday
            ? 8_000 + (index % 5) * 1_200
            : isRecentPeak
              ? 32_000 + (index % 7) * 4_500
              : 4_000 + ((index * 17) % 14) * 900;
        const deletions = isGiant
          ? 12_000
          : Math.round(additions * (0.15 + (index % 4) * 0.08));
        return {
          ...record,
          additions,
          deletions,
          changedFiles: 2 + (index % 11)
        };
      })
    }
  : baseFixture;
const enterpriseHost = "github.forge-demo.test";
const enterprise = {
  ...contributionLedgerFixture(),
  identity: { id: "DEMO_U2", login: "demo-engineer", host: enterpriseHost },
  records: []
};
// `?late`: a first run. The account has no saved ledger, and its first sync
// answers only when the spec calls `__arrive()`.
const late = query.has("late");
let arrive: () => void = () => undefined;
Object.assign(window, { __arrive: () => arrive() });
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
      if (late && name === "contribution:ledger-sync")
        return new Promise((resolve) => (arrive = () => resolve({ ok: true, value: fixture })));
      if (late && name === "contribution:ledger-read") return { ok: true, value: null };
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
                    ...(late
                      ? []
                      : [
                          {
                            kind: "github",
                            host: enterpriseHost,
                            enabled: true,
                            account: "demo-engineer"
                          }
                        ])
                  ]
                }
              : name === "contribution:ledger-hosts"
                ? []
                : name === "contribution:ledger-verify"
                  ? { identity: ledger.identity, ledger: late ? null : ledger }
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
