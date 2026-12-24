import { useGT } from "gt-react";

import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingResetButton } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { useSettingsTextField } from "./useSettingsTextField";

export function ThreadTitleInstructionsSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const { targets } = useSettingsScope();
  const scopeKey = targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",");
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["threadTitleInstructions"]);
  const field = useSettingsTextField(
    settings.threadTitleInstructions,
    mixed,
    scopeKey,
    (value, onFailed) => updateSettings({ threadTitleInstructions: value }, { onFailed }),
  );

  return (
    <SettingsRow
      serverScoped
      settingKeys={["threadTitleInstructions"]}
      {...searchableSetting("thread-title-instructions")}
      description={gt`Appended to the prompt for new and regenerated thread titles.`}
      resetAction={
        mixed || settings.threadTitleInstructions !== "" ? (
          <SettingResetButton
            ariaLabel={gt`Reset thread title instructions to default`}
            onClick={() => updateSettings({ threadTitleInstructions: "" })}
          />
        ) : null
      }
    >
      <div className="mt-3 max-w-2xl pb-3.5">
        <Textarea
          aria-label={gt`Thread title instructions`}
          defaultValue={mixed ? "" : settings.threadTitleInstructions}
          {...field}
          rows={4}
          placeholder={
            mixed
              ? gt`Mixed. Enter instructions to apply to all selected targets.`
              : gt`Keep titles to a few words. Lead with the main subject.`
          }
        />
      </div>
    </SettingsRow>
  );
}
