import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { findSameRepositoryFolderProject } from "@t3tools/client-runtime/state/project-grouping";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { readRefExists } from "@t3tools/client-runtime/state/vcs";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { isTriagePrompt } from "@t3tools/shared/triagePrompt";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { readComposerDraft } from "../../state/composerDrafts.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import {
  isNewChatDraftMachineLocked,
  isNewChatDraftVoiceActive,
  type NewChatDraft,
  newChatDraftAtom,
  newChatDraftSourceKey,
  updateNewChat,
} from "../../state/newChat.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { ConnectionDiagnosisDetails } from "../settings/ConnectionDiagnosisDetails.tsx";
import { reconnectEnvironment, setEnvironmentPinned } from "../settings/environmentActions.ts";
import {
  connectionDiagnosis,
  connectionState,
  environmentStatusText,
  phaseColor,
} from "../settings/environmentStatus.ts";
import { prepareTriageSession } from "../triage/useStartTriage.ts";
import { useNewChatContext } from "./newChatContext.ts";

function EnvironmentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly pinned: boolean;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const presentation = useAtomValue(environmentPresentations.presentationAtom(props.environmentId));
  const state = connectionState(useAtomValue(environmentCatalog.stateAtom(props.environmentId)));
  const diagnosis = connectionDiagnosis(presentation, state, m);
  const connection = presentation?.connection;
  const status =
    diagnosis?.headline ??
    (connection === undefined
      ? m(msg("Offline"))
      : // An unsupported client's error is its explanation; other errors show in the details.
        environmentStatusText(
          connection.phase === "unsupported" ? connection : { ...connection, error: null },
          m,
        ));
  return (
    <View>
      <View layout={{ flexDirection: "row", alignItems: "center" }}>
        <Pressable
          onPress={props.onPress}
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 11,
            minHeight: 64,
            paddingLeft: 14,
            paddingRight: 16,
            paddingTop: 12,
            paddingBottom: 12,
          }}
        >
          <Icon
            name={
              MACHINE_SYMBOLS[resolveEnvironmentMachineKind(presentation?.serverConfig ?? null)]
            }
            size={20}
            color={theme.iconMuted}
          />
          <View layout={{ flex: 1, gap: 4 }}>
            <Text
              fontSize={16}
              fontWeight="medium"
              color={theme.foreground}
              numberOfLines={1}
              iosRenderer="label"
            >
              {props.title}
            </Text>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <View
                layout={{ width: 6, height: 6 }}
                style={{
                  background: phaseColor(theme, connection?.phase ?? "offline"),
                  cornerRadius: 3,
                }}
              />
              <Text fontSize={12} color={theme.muted} numberOfLines={2} layout={{ flexShrink: 1 }}>
                {status}
              </Text>
            </View>
          </View>
          {props.selected ? <Icon name="checkmark" size={16} color={theme.foreground} /> : null}
        </Pressable>
        <Pressable
          onPress={() => setEnvironmentPinned(props.environmentId, !props.pinned)}
          accessibilityTitle={
            props.pinned
              ? m(msg`Unpin ${{ title: props.title }}`)
              : m(msg`Pin ${{ title: props.title }}`)
          }
          layout={{ width: 40, minHeight: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="pin" size={14} color={props.pinned ? theme.foreground : theme.iconMuted} />
        </Pressable>
        <Pressable
          onPress={() => setExpanded(!expanded)}
          accessibilityTitle={
            expanded
              ? m(msg`Collapse details for ${{ environment: props.title }}`)
              : m(msg`Expand details for ${{ environment: props.title }}`)
          }
          layout={{ width: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name={expanded ? "chevron.up" : "chevron.down"} size={13} color={theme.iconMuted} />
        </Pressable>
      </View>
      {expanded ? (
        <View layout={{ gap: 12, paddingLeft: 16, paddingRight: 16, paddingBottom: 16 }}>
          {diagnosis === null ? (
            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
              {status}
            </Text>
          ) : (
            <ConnectionDiagnosisDetails hostLabel={props.title} diagnosis={diagnosis} />
          )}
          {state.retryAt ? (
            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
              {m(msg`Next reconnect at ${{ time: new Date(state.retryAt).toLocaleTimeString() }}`)}
            </Text>
          ) : null}
          {connection?.phase === "connected" ? null : (
            <Button
              label={m(msg("Reconnect now"))}
              onPress={() => reconnectEnvironment(props.environmentId)}
            />
          )}
        </View>
      ) : null}
    </View>
  );
}

function EnvironmentPicker(props: { readonly draft: NewChatDraft }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const { targets, allProjects, environmentId, project, workspaceMode } = useNewChatContext(
    props.draft,
  );
  const latestSwitchRef = useRef<object | null>(null);
  useEffect(
    () => () => {
      latestSwitchRef.current = null;
    },
    [],
  );
  const select = (chosen: EnvironmentId) => {
    if (chosen === environmentId) {
      latestSwitchRef.current = null;
      navigation.goBack();
      return;
    }
    const current = appAtomRegistry.get(newChatDraftAtom) ?? props.draft;
    if (isNewChatDraftMachineLocked(current) || isNewChatDraftVoiceActive(current)) {
      navigation.goBack();
      return;
    }
    const sourceKey = newChatDraftSourceKey(current);
    const sourceText = sourceKey === null ? "" : readComposerDraft(sourceKey).text;
    if (isTriagePrompt(sourceText)) {
      const request = {};
      latestSwitchRef.current = request;
      void (async () => {
        const triage = await prepareTriageSession(chosen);
        if (latestSwitchRef.current !== request) return;
        const result =
          triage._tag === "Failure"
            ? triage
            : await runAtomCommand(
                appAtomRegistry,
                projectEnvironment.openScratch,
                { environmentId: chosen, input: {} },
                { reportFailure: false },
              );
        if (latestSwitchRef.current !== request) return;
        latestSwitchRef.current = null;
        const live = appAtomRegistry.get(newChatDraftAtom);
        if (live?.threadId !== current.threadId || newChatDraftSourceKey(live) !== sourceKey) {
          return;
        }
        if (triage._tag === "Failure" || result._tag === "Failure") {
          const failure =
            triage._tag === "Failure" ? triage : result._tag === "Failure" ? result : null;
          if (failure !== null && !isAtomCommandInterrupted(failure)) {
            alert(
              mNow(msg("Could not start triage")),
              errorDisplayMessage(squashAtomCommandFailure(failure), mNow) ??
                (triage._tag === "Failure"
                  ? mNow(msg("The server could not prepare it."))
                  : mNow(msg("The folder for threads without a project could not be created."))),
            );
          }
          return;
        }
        if (
          updateNewChat(
            {
              environmentId: chosen,
              projectId: result.value.id,
              workspaceMode: "local",
              baseBranch: null,
              repositories: null,
            },
            { preparedTriagePrompt: triage.value.prompt },
          )
        ) {
          navigation.goBack();
        }
      })();
      return;
    }
    latestSwitchRef.current = null;
    // An open project at the same folder of the repository on the other machine, else the same title.
    const onChosen = allProjects.filter((entry) => entry.environmentId === chosen);
    const match =
      (project ? findSameRepositoryFolderProject(project, onChosen) : undefined) ??
      onChosen.find((entry) => entry.title === project?.title);
    // A base picked for a new worktree goes along; one the destination lacks falls back below.
    const base =
      match !== undefined && match.workspaceRoot !== "" && workspaceMode === "worktree"
        ? props.draft.baseBranch
        : null;
    const switched = updateNewChat({
      environmentId: chosen,
      projectId: match?.id ?? null,
      baseBranch: base,
      repositories: null,
    });
    if (switched && match !== undefined && base !== null) {
      void readRefExists(appAtomRegistry, vcsEnvironment.readRefs, {
        environmentId: chosen,
        cwd: match.workspaceRoot,
        name: base,
      }).then((exists) => {
        const draft = appAtomRegistry.get(newChatDraftAtom);
        if (
          exists === false &&
          draft?.environmentId === chosen &&
          draft.projectId === match.id &&
          draft.baseBranch === base
        )
          updateNewChat({ baseBranch: null });
      });
    }
    navigation.goBack();
  };
  const pinnedTargets = targets.filter((target) => target.pinned);
  const otherTargets = targets.filter((target) => !target.pinned);
  const renderRows = (items: typeof targets) =>
    items.map((target) => (
      <EnvironmentRow
        key={target.environmentId}
        environmentId={target.environmentId}
        title={target.label}
        pinned={target.pinned}
        selected={target.environmentId === environmentId}
        onPress={() => select(target.environmentId)}
      />
    ));
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Environment")) }} />
      <ScrollPage paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {pinnedTargets.length > 0 ? (
          <View layout={{ gap: 20 }}>
            <GroupedSection
              key="pinned"
              title={m(msg({ context: "section heading for pinned environments" })`Pinned`)}
            >
              {renderRows(pinnedTargets)}
            </GroupedSection>
            {otherTargets.length > 0 ? (
              <GroupedSection
                key="other"
                title={m(
                  msg({ context: "section heading for unpinned environments" })`Other environments`,
                )}
              >
                {renderRows(otherTargets)}
              </GroupedSection>
            ) : null}
          </View>
        ) : (
          <GroupedSection key="environments">{renderRows(targets)}</GroupedSection>
        )}
      </ScrollPage>
    </View>
  );
}

/** apps/mobile's NewTaskEnvironment picker: each enabled environment with its connection status. */
export function NewChatEnvironmentScreen() {
  const draft = useAtomValue(newChatDraftAtom);
  return draft === null ? null : <EnvironmentPicker draft={draft} />;
}
