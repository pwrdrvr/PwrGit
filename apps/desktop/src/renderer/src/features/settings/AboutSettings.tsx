import { useEffect, useState } from "react";
import {
  PWRGIT_LINKS,
  releaseNotesUrl,
  type AppDocumentKind,
  type AppIdentity,
  type PwrGitLinkName
} from "@pwrgit/shared";
import { BusyLabel } from "../../lib/BusyLabel";
import { CopyButton } from "../../lib/CopyButton";
import { copyText } from "../../lib/copyText";
import { dispatch } from "../../lib/pwrgit";
import { ReleaseNotesLink } from "../update/ReleaseNotesLink";
import {
  SettingsField,
  SettingsPanelHead,
  SettingsSectionStack,
  SettingsSection
} from "./SettingsLayout";

type ProductResource = {
  key: PwrGitLinkName;
  label: string;
  sub?: string;
  openLabel: string;
};

const RESOURCES: ProductResource[] = [
  {
    key: "documentation",
    label: "Documentation",
    openLabel: "Open documentation"
  },
  {
    key: "website",
    label: "Website",
    openLabel: "Open website"
  },
  {
    key: "releases",
    label: "Releases",
    openLabel: "Open releases"
  },
  {
    key: "source",
    label: "Source code",
    openLabel: "View source"
  }
];

const SUPPORT: ProductResource[] = [
  {
    key: "issues",
    label: "Report an issue",
    sub: "Public. Remove private details from diagnostics first.",
    openLabel: "Open issue tracker"
  },
  {
    key: "security",
    label: "Report a vulnerability",
    sub: "Report privately, never in a public issue. Leave out secrets, tokens and private code.",
    openLabel: "Open security policy"
  }
];

function releaseName(identity: AppIdentity): string {
  const train = identity.release.train === "stable" ? "Stable" : "Beta";
  const track =
    identity.release.channel === "latest" ? "Latest" : "Prerelease";
  return `${train} · ${track}`;
}

function ResourceActions(props: {
  resource: ProductResource;
  opening: boolean;
  onOpen: () => void;
}) {
  const url = PWRGIT_LINKS[props.resource.key];
  return (
    <div className="about-resource-actions">
      <div className="about-resource-actions__buttons">
        <button
          className="settings-button"
          disabled={props.opening}
          type="button"
          onClick={props.onOpen}
        >
          <BusyLabel busy={props.opening} idle={props.resource.openLabel} working="Opening…" />
        </button>
        <CopyButton
          ariaLabel={`Copy address: ${props.resource.label}`}
          className="settings-button"
          copy={() => copyText(url)}
          label="Copy address"
        />
      </div>
      <code className="about-resource-url">{url}</code>
    </div>
  );
}

/** Product identity, support, source, and exact bundled legal documents. */
export function AboutSettings() {
  const [identity, setIdentity] = useState<AppIdentity | null>(null);
  const [identityError, setIdentityError] = useState<string | null>(null);
  const [identityRequest, setIdentityRequest] = useState(0);
  const [openingDocument, setOpeningDocument] =
    useState<AppDocumentKind | null>(null);
  const [documentError, setDocumentError] = useState<{
    kind: AppDocumentKind;
    message: string;
  } | null>(null);
  const [openingLink, setOpeningLink] = useState<PwrGitLinkName | null>(null);
  const [linkErrors, setLinkErrors] = useState<
    Partial<Record<PwrGitLinkName, string>>
  >({});
  useEffect(() => {
    let canceled = false;
    setIdentityError(null);
    void dispatch("app:readIdentity", undefined)
      .then((result) => {
        if (canceled) return;
        if (result.ok) {
          setIdentity(result.value);
          return;
        }
        setIdentityError(
          `Couldn’t read the build details: ${result.error.message}`
        );
      })
      .catch((cause: unknown) => {
        if (canceled) return;
        setIdentityError(
          `Couldn’t read the build details: ${cause instanceof Error ? cause.message : String(cause)}`
        );
      });
    return () => {
      canceled = true;
    };
  }, [identityRequest]);

  const openDocument = async (kind: AppDocumentKind): Promise<void> => {
    setOpeningDocument(kind);
    setDocumentError(null);
    try {
      const result = await dispatch("app:openDocumentWindow", { kind });
      if (!result.ok) {
        setDocumentError({ kind, message: result.error.message });
      }
    } catch (cause) {
      setDocumentError({
        kind,
        message: cause instanceof Error ? cause.message : String(cause)
      });
    } finally {
      setOpeningDocument(null);
    }
  };

  const openResource = async (resource: ProductResource): Promise<void> => {
    setOpeningLink(resource.key);
    setLinkErrors((current) => ({ ...current, [resource.key]: undefined }));
    try {
      const result = await dispatch("shell:openExternal", {
        url: PWRGIT_LINKS[resource.key]
      });
      if (!result.ok) {
        setLinkErrors((current) => ({
          ...current,
          [resource.key]: `Couldn’t open ${resource.label.toLowerCase()}. ${result.error.message}`
        }));
      }
    } catch (cause) {
      setLinkErrors((current) => ({
        ...current,
        [resource.key]: `Couldn’t open ${resource.label.toLowerCase()}. ${cause instanceof Error ? cause.message : String(cause)}`
      }));
    } finally {
      setOpeningLink(null);
    }
  };

  const renderResources = (resources: ProductResource[]) =>
    resources.map((resource) => (
      <SettingsField
        key={resource.key}
        label={resource.label}
        {...(resource.sub === undefined ? {} : { sub: resource.sub })}
        control={
          <ResourceActions
            resource={resource}
            opening={openingLink === resource.key}
            onOpen={() => {
              void openResource(resource);
            }}
          />
        }
        error={linkErrors[resource.key]}
      />
    ));

  return (
    <SettingsSectionStack aria-label="About PwrGit" paneId="about">
      <SettingsPanelHead
        title="About PwrGit"
      />

      <SettingsSection title="This build">
        {identity === null ? (
          <div className="about-identity-state">
            {identityError === null ? (
              <p role="status">Loading build details…</p>
            ) : (
              <>
                <p role="alert">{identityError}</p>
                <button
                  className="settings-button"
                  type="button"
                  onClick={() => setIdentityRequest((request) => request + 1)}
                >
                  Retry
                </button>
              </>
            )}
          </div>
        ) : (
          <div className="settings-fields">
            <SettingsField
              label="Version"
              control={
                <span className="about-identity-version">
                  <code className="about-identity-value">
                    v{identity.version}
                  </code>
                  {/* The documents this pane opens below describe the build
                      that is RUNNING — the license and the third-party
                      notices — and neither says what changed in it. The
                      release page does, and this is the only place the running
                      version is named. A development build is not a published
                      release, so the control disappears; the Releases row
                      below is the index for that case. */}
                  <ReleaseNotesLink
                    url={releaseNotesUrl(identity.version)}
                    className="settings-notes-link"
                    ariaLabel={`Release notes for v${identity.version}`}
                  />
                </span>
              }
            />
            <SettingsField
              label="Release channel"
              control={
                <span className="about-identity-value">
                  {releaseName(identity)}
                </span>
              }
            />
            <SettingsField
              label="Build type"
              control={
                <span className="about-identity-value">
                  {identity.buildType === "packaged"
                    ? "Packaged"
                    : "Development"}
                </span>
              }
            />
            <SettingsField
              label="Platform"
              control={
                <span className="about-identity-value">
                  {identity.platform.name} {identity.platform.version} (
                  {identity.platform.arch})
                </span>
              }
            />
            <SettingsField
              label="Runtime"
              control={
                <span className="about-identity-value">
                  Electron {identity.electronVersion}
                </span>
              }
            />
            <SettingsField
              label="Diagnostics"
              sub="The details above, as text."
              control={
                <CopyButton
                  className="settings-button"
                  copy={() => copyText(identity.diagnosticsText)}
                  label="Copy diagnostics"
                />
              }
            />
          </div>
        )}
      </SettingsSection>

      <SettingsSection title="Resources">
        <div className="settings-fields">{renderResources(RESOURCES)}</div>
      </SettingsSection>

      <SettingsSection title="Reporting">
        <div className="settings-fields">{renderResources(SUPPORT)}</div>
      </SettingsSection>

      <SettingsSection title="Licenses">
        <div className="settings-fields">
          <SettingsField
            label="MIT License"
            control={
              <button
                className="settings-button"
                disabled={openingDocument !== null}
                type="button"
                onClick={() => {
                  void openDocument("license");
                }}
              >
                <BusyLabel busy={openingDocument === "license"} idle="View license" working="Opening…" />
              </button>
            }
            error={
              documentError?.kind === "license"
                ? documentError.message
                : undefined
            }
          />
          <SettingsField
            label="Third-party notices"
            control={
              <button
                className="settings-button"
                disabled={openingDocument !== null}
                type="button"
                onClick={() => {
                  void openDocument("third-party-notices");
                }}
              >
                <BusyLabel busy={openingDocument === "third-party-notices"} idle="View notices" working="Opening…" />
              </button>
            }
            error={
              documentError?.kind === "third-party-notices"
                ? documentError.message
                : undefined
            }
          />
        </div>
      </SettingsSection>

    </SettingsSectionStack>
  );
}
