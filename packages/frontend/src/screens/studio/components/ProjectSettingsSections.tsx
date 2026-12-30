import { useId } from "react";
import { Field } from "../../../components/Field";
import { SettingsFormLayout } from "../../../components/SettingsFormLayout";
import { SettingsFormActions } from "../../../components/SettingsFormActions";
import { SettingsActionRow } from "../../../components/SettingsActionRow";
import { Button } from "../../../components/Button";
import { HumanAvatar } from "../../../components/HumanAvatar";
import { Input } from "../../../components/Input";
import { InlineNotice } from "../../../components/InlineNotice";
import { Select } from "../../../components/Select";
import { Text } from "../../../components/Text";
import { LoadingStatus } from "../../../components/LoadingStatus";
import { type ControllerOrgInvitation, type ControllerProjectMember } from "../../../sdk/instafy";
import type { OrgInvitationRoleConflict } from "../../../org/useInviteActions";
import type { PreparedEmailInvite } from "../../../sharing/preparedEmailInvite";
import { PreparedEmailInviteNotice } from "./PreparedEmailInviteNotice";
import { ProjectProviderBindingsCard } from "./ProjectProviderBindingsCard";
import { SettingsSection } from "./SettingsSection";
import { SettingsSurface } from "./SettingsSurface";
import { SpaceIdentityEditor } from "./SpaceIdentityEditor";
import { NativeSubagentSettings } from "./NativeSubagentSettings";
import { ProjectAiPolicySettings } from "./ProjectAiPolicySettings";
import { ResearchBudgetSettings } from "./ResearchBudgetSettings";

function truncateIdentifier(value: string, max = 16) {
  const trimmed = value.trim();
  if (trimmed.length <= max) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(4, max - 5))}…${trimmed.slice(-4)}`;
}

type ProjectSettingsSectionsProps = {
  activeProjectId: string | null;
  activeProjectName: string | null;
  canShareProject: boolean;
  canWriteProject: boolean;
  runtimeControllerEnabled: boolean;
  currentUserId: string | null;
  showProjectBasics: boolean;
  projectAccessPanel: "guests" | "providers" | null;
  projectInviteEmail: string;
  projectInviteRole: string;
  projectInvitePending: boolean;
  projectInviteError: string | null;
  projectInviteEmailValid: boolean;
  preparedEmailInvite: PreparedEmailInvite | null;
  onProjectInviteEmailChange: (value: string) => void;
  onProjectInviteRoleChange: (value: string) => void;
  onInviteProjectMember: () => void;
  projectInvitationsError: string | null;
  projectInvitationsLoading: boolean;
  projectInvitations: ControllerOrgInvitation[];
  sortedProjectInvitations: ControllerOrgInvitation[];
  projectInviteCancelPendingId: string | null;
  onCancelProjectInvite: (invitationId: string, label: string) => void;
  projectInviteRoleUpdatePendingId: string | null;
  onPendingProjectInviteRoleChange: (
    invitationId: string,
    nextRole: string,
    label: string,
  ) => void;
  projectInviteRoleConflict: (OrgInvitationRoleConflict & { email: string }) | null;
  projectInviteConflictPending: boolean;
  onApplyProjectInviteRoleConflict: () => void;
  onDismissProjectInviteRoleConflict: () => void;
  inviteLinkRole: string;
  activeInviteLinkRole: string | null;
  inviteLinkPending: boolean;
  inviteLinksError: string | null;
  inviteLinksLoading: boolean;
  inviteLinkUrl: string | null;
  onInviteLinkRoleChange: (value: string) => void;
  onCreateInviteLink: () => void;
  onCopyInviteLink: () => void;
  onRevokeInviteLink: () => void;
  projectMembersLoading: boolean;
  projectMembers: ControllerProjectMember[];
  sortedProjectMembers: ControllerProjectMember[];
  projectMembersError: string | null;
  onRetryProjectMembers: () => void;
  projectMemberUpdatePendingId: string | null;
  projectMemberRemovePendingId: string | null;
  onProjectRoleChange: (userId: string, nextRole: string) => void;
  onRemoveProjectMember: (userId: string, label: string) => void;
  projectNameDraft: string;
  projectNameSaving: boolean;
  projectNameDirty: boolean;
  projectNameInvalid: boolean;
  onProjectNameChange: (value: string) => void;
  onProjectNameSave: () => void;
  onProjectNameCancel: () => void;
  projectDefaultsRefreshPending: boolean;
  onRefreshProjectDefaults: () => void;
};

export function ProjectSettingsSections({
  activeProjectId,
  activeProjectName,
  canShareProject,
  canWriteProject,
  runtimeControllerEnabled,
  currentUserId,
  showProjectBasics,
  projectAccessPanel,
  projectInviteEmail,
  projectInviteRole,
  projectInvitePending,
  projectInviteError,
  projectInviteEmailValid,
  preparedEmailInvite,
  onProjectInviteEmailChange,
  onProjectInviteRoleChange,
  onInviteProjectMember,
  projectInvitationsError,
  projectInvitationsLoading,
  projectInvitations,
  sortedProjectInvitations,
  projectInviteCancelPendingId,
  onCancelProjectInvite,
  projectInviteRoleUpdatePendingId,
  onPendingProjectInviteRoleChange,
  projectInviteRoleConflict,
  projectInviteConflictPending,
  onApplyProjectInviteRoleConflict,
  onDismissProjectInviteRoleConflict,
  inviteLinkRole,
  activeInviteLinkRole,
  inviteLinkPending,
  inviteLinksError,
  inviteLinksLoading,
  inviteLinkUrl,
  onInviteLinkRoleChange,
  onCreateInviteLink,
  onCopyInviteLink,
  onRevokeInviteLink,
  projectMembersLoading,
  projectMembers,
  sortedProjectMembers,
  projectMembersError,
  onRetryProjectMembers,
  projectMemberUpdatePendingId,
  projectMemberRemovePendingId,
  onProjectRoleChange,
  onRemoveProjectMember,
  projectNameDraft,
  projectNameSaving,
  projectNameDirty,
  projectNameInvalid,
  onProjectNameChange,
  onProjectNameSave,
  onProjectNameCancel,
  projectDefaultsRefreshPending,
  onRefreshProjectDefaults,
}: ProjectSettingsSectionsProps) {
  const fieldId = useId();
  const showGuestAccess = projectAccessPanel === "guests";
  const showProviderAccess = projectAccessPanel === "providers";

  return (
    <div className="space-y-4">
      {showProjectBasics ? (
        <SettingsFormLayout>
          <SettingsSection
            title="Space name"
            description="Rename this space. Guests will see the updated name in the studio header and invite links."
          >
            <form className="space-y-4" onSubmit={event => {
              event.preventDefault();
              if (canWriteProject && !projectNameSaving && !projectNameInvalid && projectNameDirty) onProjectNameSave();
            }}>
              <Field label="Name" htmlFor="project-settings-name">
                <Input id="project-settings-name" value={projectNameDraft}
                  placeholder="Name this space"
                  onChange={event => onProjectNameChange(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === "Escape" && !projectNameSaving) {
                      event.preventDefault(); event.stopPropagation(); onProjectNameCancel();
                    }
                  }}
                  disabled={!canWriteProject || projectNameSaving}
                  aria-invalid={projectNameDirty && projectNameInvalid || undefined}
                  data-testid="project-settings-name-input" />
              </Field>
              <SettingsFormActions saveLabel="Save name" saving={projectNameSaving}
                disabled={!canWriteProject || projectNameInvalid || !projectNameDirty}
                onCancel={onProjectNameCancel} cancelDisabled={!canWriteProject || !projectNameDirty}
                saveTestId="project-settings-name-save" cancelTestId="project-settings-name-cancel" />
            </form>
          </SettingsSection>

          {activeProjectId ? <SpaceIdentityEditor key={activeProjectId} projectId={activeProjectId} name={activeProjectName} canWrite={canWriteProject} enabled={runtimeControllerEnabled} /> : null}

          {activeProjectId && currentUserId && runtimeControllerEnabled ? (
            <ProjectAiPolicySettings key={`ai:${currentUserId}:${activeProjectId}`} projectId={activeProjectId} userId={currentUserId} />
          ) : null}
          {activeProjectId && currentUserId && runtimeControllerEnabled ? <NativeSubagentSettings key={`${currentUserId}:${activeProjectId}`} projectId={activeProjectId} /> : null}
          {activeProjectId && currentUserId && runtimeControllerEnabled ? <ResearchBudgetSettings key={`research:${currentUserId}:${activeProjectId}`} projectId={activeProjectId} /> : null}

          <SettingsActionRow
            title="Managed defaults"
            description="Update pinned skills and docs, and add missing defaults. Your local edits are kept."
            testId="project-defaults-section"
            action={<Button
                  onPress={onRefreshProjectDefaults}
                  isDisabled={!canWriteProject || !activeProjectId || !runtimeControllerEnabled || projectDefaultsRefreshPending}
                  variant="outline"
                  preset="form"
                  data-testid="project-defaults-refresh"
                  className="shrink-0 whitespace-nowrap"
                >
                  {projectDefaultsRefreshPending ? "Refreshing…" : "Refresh defaults"}
                </Button>}
          />
        </SettingsFormLayout>
      ) : null}

      {showGuestAccess ? (
        <>
          <SettingsSection
            title="Prepare email invite"
            description="Create a space-specific secure link to send yourself. Instafy does not send the email yet. Read & write can edit; read-only can view."
          >
        {!canShareProject ? (
          <Text variant="caption" tone="muted">
            {canWriteProject
              ? "You can edit this space, but your role cannot grant access to new people."
              : "You have read-only access and cannot invite people to this space."}
          </Text>
        ) : null}
        <SettingsFormLayout>
          <div className="grid gap-3 @min-[32rem]/settings-content:grid-cols-[minmax(0,1fr)_minmax(180px,220px)]">
            <Field
              label="Email"
              htmlFor={`${fieldId}-email`}
              error={!projectInviteEmailValid && projectInviteEmail.trim().length > 0 ? "Enter a valid email address." : null}
            >
              <Input
                id={`${fieldId}-email`}
                type="email"
                placeholder="name@example.com"
                value={projectInviteEmail}
                onChange={(event) => onProjectInviteEmailChange(event.target.value)}
                disabled={!canShareProject || projectInvitePending}
                data-testid="project-member-invite-email"
              />
            </Field>
            <Field label="Access" htmlFor={`${fieldId}-role`}>
              <Select id={`${fieldId}-role`}
                value={projectInviteRole}
                onChange={(event) => onProjectInviteRoleChange(event.target.value)}
                data-testid="project-member-invite-role"
                disabled={!canShareProject || projectInvitePending}
              >
                <option value="viewer">Read-only</option>
                <option value="builder">Read &amp; write</option>
              </Select>
            </Field>
          </div>
          {projectInviteError ? (
            <InlineNotice
              tone="danger"
              role="alert"
              className="mt-1"
              data-testid="project-member-invite-error"
            >
              {projectInviteError}
            </InlineNotice>
          ) : null}
          {projectInviteRoleConflict ? (
            <InlineNotice
              tone="warning"
              role="status"
              data-testid="project-invite-role-conflict"
              actions={<>
                <Button
                  onPress={onApplyProjectInviteRoleConflict}
                  isDisabled={projectInviteConflictPending}
                  variant="primary"
                  preset="inline"
                  data-testid="project-invite-role-conflict-apply"
                >
                  {projectInviteConflictPending
                    ? "Updating…"
                    : `Change to ${projectInviteRoleConflict.requestedRole}`}
                </Button>
                <Button
                  onPress={onDismissProjectInviteRoleConflict}
                  isDisabled={projectInviteConflictPending}
                  variant="ghost"
                  preset="inline"
                  data-testid="project-invite-role-conflict-dismiss"
                >
                  Keep {projectInviteRoleConflict.existingRole}
                </Button>
              </>}
            >
              {projectInviteRoleConflict.email} already has a pending{" "}
              {projectInviteRoleConflict.existingRole} invite. Its link keeps
              working either way.
            </InlineNotice>
          ) : null}
          <div className="flex justify-end">
            <Button
              onPress={onInviteProjectMember}
              isDisabled={projectInvitePending || !projectInviteEmailValid || !canShareProject}
              variant="primary"
              preset="form"
              data-testid="project-member-invite-submit"
              className="w-full @min-[32rem]/settings-content:w-auto"
            >
              {projectInvitePending ? "Preparing…" : "Prepare"}
            </Button>
          </div>
          {preparedEmailInvite ? (
            <PreparedEmailInviteNotice
              invite={preparedEmailInvite}
              testIdPrefix="project-email-invite"
            />
          ) : null}
        </SettingsFormLayout>
          </SettingsSection>

          <SettingsSection
            title={
              <span className="inline-flex flex-wrap items-center gap-2">
                Pending invitations
                <Text as="span" variant="caption" tone="muted" data-testid="project-invitations-count">
                  {projectInvitations.length}
                </Text>
              </span>
            }
          >
        <SettingsSurface padding="none" className="overflow-hidden">
          {projectInvitationsError ? (
            <InlineNotice tone="danger" role="alert" className="m-3">
              {projectInvitationsError}
            </InlineNotice>
          ) : projectInvitationsLoading && projectInvitations.length === 0 ? (
            <Text variant="caption" tone="muted" className="px-3 py-3">
              Loading invitations…
            </Text>
          ) : projectInvitations.length === 0 ? (
            <Text variant="body" tone="muted" className="px-3 py-3">
              No pending invitations.
            </Text>
          ) : (
            <div className="divide-y divide-slate-200/70 dark:divide-slate-800">
              {sortedProjectInvitations.map((invite) => {
                const cancelDisabled = projectInviteCancelPendingId === invite.id;
                const roleUpdatePending = projectInviteRoleUpdatePendingId === invite.id;
                const sentAt = new Date(invite.createdAt);
                const sentLabel = Number.isNaN(sentAt.valueOf()) ? null : sentAt.toLocaleDateString();
                const expiresAt = invite.expiresAt ? new Date(invite.expiresAt) : null;
                const expiresLabel =
                  expiresAt && !Number.isNaN(expiresAt.valueOf())
                    ? expiresAt.toLocaleDateString()
                    : null;
                return (
                  <div
                    key={invite.id}
                    className="flex flex-wrap items-start justify-between gap-3 px-3 py-3"
                    data-testid={`project-invite-row-${invite.id}`}
                  >
                    <div className="min-w-0">
                      <Text variant="bodyStrong" tone="primary" className="truncate">
                        {invite.email}
                      </Text>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2">
                        {sentLabel ? (
                          <Text variant="caption" tone="muted">
                            Created {sentLabel}
                          </Text>
                        ) : null}
                        {expiresLabel ? (
                          <Text
                            variant="caption"
                            tone="muted"
                            data-testid={`project-invite-expires-${invite.id}`}
                          >
                            Expires {expiresLabel}
                          </Text>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Select
                        value={invite.role}
                        disabled={roleUpdatePending || cancelDisabled}
                        data-testid={`project-invite-role-${invite.id}`}
                        onChange={(event) =>
                          onPendingProjectInviteRoleChange(
                            invite.id,
                            event.target.value,
                            invite.email,
                          )
                        }
                        size="xs"
                        radius="lg"
                        fullWidth={false}
                        className="w-32 shrink-0"
                      >
                        <option value="viewer">Viewer</option>
                        <option value="builder">Builder</option>
                      </Select>
                      <Button
                        onPress={() => onCancelProjectInvite(invite.id, invite.email)}
                        isDisabled={cancelDisabled || roleUpdatePending}
                        variant="ghost"
                        preset="inline"
                        data-testid={`project-invite-cancel-${invite.id}`}
                      >
                        {cancelDisabled ? "Canceling…" : "Cancel"}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </SettingsSurface>
          </SettingsSection>

          <SettingsSection
            title="Invite link"
            description={
              <>
                Create a link that grants access to{" "}
                <Text as="span" variant="captionStrong" tone="secondary">
                  {activeProjectName ?? "this space"}
                </Text>
                . Guests won&apos;t see your other spaces.
              </>
            }
          >
        {inviteLinksError ? (
          <InlineNotice tone="danger" role="alert">
            {inviteLinksError}
          </InlineNotice>
        ) : null}
        {!canShareProject ? (
          <Text variant="caption" tone="muted">
            {canWriteProject
              ? "You can edit this space, but your role cannot manage invite links."
              : "You have read-only access and cannot manage invite links."}
          </Text>
        ) : null}
        <SettingsFormLayout>
          <div className="grid gap-2 @min-[32rem]/settings-content:grid-cols-[minmax(0,1fr)_auto] @min-[32rem]/settings-content:items-end">
            <Field label={inviteLinkUrl ? "Access for replacement link" : "Access"} htmlFor={`${fieldId}-link-role`}>
              <Select id={`${fieldId}-link-role`}
                value={inviteLinkRole}
                onChange={(event) => onInviteLinkRoleChange(event.target.value)}
                data-testid="org-invite-link-role"
                disabled={!canShareProject || inviteLinkPending}
              >
                <option value="viewer">Read-only</option>
                <option value="builder">Read &amp; write</option>
              </Select>
            </Field>
            <Button
              onPress={onCreateInviteLink}
              isDisabled={!canShareProject || inviteLinkPending}
              variant="outline"
              preset="form"
              data-testid="org-invite-link-create"
              className="w-full @min-[32rem]/settings-content:w-auto"
            >
              {inviteLinkPending ? "Working…" : inviteLinkUrl ? "Rotate link" : "Create link"}
            </Button>
          </div>
          {inviteLinkUrl ? (
            <div className="space-y-2" data-testid="org-invite-link-current">
              <Text variant="caption" tone="muted">
                Current link · {activeInviteLinkRole === "builder" ? "Read & write" : "Read-only"}
              </Text>
              <div className="grid gap-2 @min-[32rem]/settings-content:grid-cols-[minmax(0,1fr)_auto_auto] @min-[32rem]/settings-content:items-center">
                <Input aria-label="Current invite link" value={inviteLinkUrl} readOnly data-testid="org-invite-link-url" className="min-w-0" />
                <Button
                  onPress={onCopyInviteLink}
                  variant="primary"
                  preset="form"
                  data-testid="org-invite-link-copy"
                  className="w-full @min-[32rem]/settings-content:w-auto"
                >
                  Copy current link
                </Button>
                <Button
                  onPress={onRevokeInviteLink}
                  isDisabled={!canShareProject || inviteLinkPending}
                  variant="outline"
                  preset="form"
                  data-testid="org-invite-link-revoke"
                  className="w-full @min-[32rem]/settings-content:w-auto"
                >
                  Revoke
                </Button>
              </div>
              <Text variant="caption" tone="muted">
                Rotating creates the selected access level and immediately disables this link.
              </Text>
            </div>
          ) : inviteLinksLoading ? (
            <Text variant="caption" tone="muted">
              Loading invite link…
            </Text>
          ) : null}
        </SettingsFormLayout>
          </SettingsSection>

          <SettingsSection
            title="Space guests"
            description="Guests invited by email or link can access only this space."
            actions={
              <Text variant="caption" tone="muted" data-testid="project-members-count">
                {projectMembers.length === 1 ? "1 guest" : `${projectMembers.length} guests`}
              </Text>
            }
            data-testid="project-guests-section"
          >
        {projectMembersLoading ? (
          <LoadingStatus>{projectMembers.length > 0 ? "Refreshing guests…" : "Loading guests…"}</LoadingStatus>
        ) : null}
        {!projectMembersLoading && !projectMembersError && projectMembers.length === 0 ? (
          <SettingsSurface>
            <Text variant="body" tone="muted">
              No guests have accepted access yet.
            </Text>
          </SettingsSurface>
        ) : projectMembers.length > 0 ? (
          <SettingsSurface padding="none" className="overflow-hidden">
            <div className="divide-y divide-slate-200/70 dark:divide-slate-800">
              {sortedProjectMembers.map((member) => {
                const label =
                  member.fullName?.trim() ||
                  member.email?.trim() ||
                  `Member ${truncateIdentifier(member.userId, 14)}`;
                const secondary = member.email?.trim() || truncateIdentifier(member.userId, 24);
                const isSelf = member.userId === currentUserId;
                const canEditRole = canShareProject && !isSelf;
                const canRemove = canShareProject && !isSelf;
                const roleDisabled =
                  !canEditRole ||
                  projectMemberUpdatePendingId === member.userId ||
                  projectMemberRemovePendingId === member.userId;
                const removeDisabled =
                  !canRemove ||
                  projectMemberRemovePendingId === member.userId ||
                  projectMemberUpdatePendingId === member.userId;

                return (
                  <div key={member.userId} className="px-3 py-3" data-testid={`project-member-row-${member.userId}`}>
                    <div className="flex flex-col gap-3 @min-[32rem]/settings-content:flex-row @min-[32rem]/settings-content:items-start @min-[32rem]/settings-content:justify-between">
                      <div className="flex min-w-0 items-start gap-3">
                        <HumanAvatar userId={member.userId} displayName={member.fullName} className="h-9 w-9 text-xs" />
                        <div className="min-w-0">
                          <Text variant="bodyStrong" tone="primary" className="break-words" title={label}>
                            {label}
                          </Text>
                          <Text variant="caption" tone="muted" className="break-all">
                            <span>{secondary}</span>
                            {isSelf ? " · You" : ""}
                          </Text>
                        </div>
                      </div>
                      <Select
                        value={member.role}
                        disabled={roleDisabled}
                        data-testid={`project-member-role-${member.userId}`}
                        onChange={(event) => onProjectRoleChange(member.userId, event.target.value)}
                        size="xs"
                        radius="lg"
                        fullWidth={false}
                        className="w-32 shrink-0"
                      >
                        <option value="viewer">Read-only</option>
                        <option value="builder">Read &amp; write</option>
                      </Select>
                    </div>
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                      <Text as="span" variant="caption" tone="muted">Joined {new Date(member.createdAt).toLocaleDateString()}</Text>
                      <Button
                        onPress={() => onRemoveProjectMember(member.userId, label)}
                        isDisabled={removeDisabled}
                        variant="ghost"
                        tone="danger"
                        preset="inline"
                        data-testid={`project-member-remove-${member.userId}`}
                      >
                        {projectMemberRemovePendingId === member.userId ? "Removing…" : "Remove"}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </SettingsSurface>
        ) : null}
        {projectMembersError ? (
          <InlineNotice role="alert" tone="danger" actions={
            <Button onPress={onRetryProjectMembers} isDisabled={projectMembersLoading} variant="ghost" preset="inline">
              Retry
            </Button>
          }>{projectMembersError}</InlineNotice>
        ) : null}
          </SettingsSection>

        </>
      ) : null}

      {showProviderAccess && activeProjectId ? (
        <ProjectProviderBindingsCard
          projectId={activeProjectId}
          canManageAccess={canWriteProject}
        />
      ) : null}
    </div>
  );
}
