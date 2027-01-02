import { useGT, plural, part } from "gt-react-native";
import {
  MAX_AUTO_ARCHIVE_SETTLED_SUBAGENTS_AFTER_MINUTES,
  MIN_AUTO_ARCHIVE_SETTLED_SUBAGENTS_AFTER_MINUTES,
} from "@t3tools/contracts/settings";
import type { ComponentProps } from "react";
import { NumberField } from "../../../components/ui/NumberField";

export type AutoArchiveMinutesFieldProps = Pick<
  ComponentProps<typeof NumberField>,
  "value" | "onValueChange" | "disabled"
>;

export function AutoArchiveMinutesField(props: AutoArchiveMinutesFieldProps) {
  const gt = useGT();
  return (
    <NumberField
      {...props}
      min={MIN_AUTO_ARCHIVE_SETTLED_SUBAGENTS_AFTER_MINUTES}
      max={MAX_AUTO_ARCHIVE_SETTLED_SUBAGENTS_AFTER_MINUTES}
      label={gt`Minutes before auto-archive`}
      formatValue={(value) =>
        gt`${plural(
          { count: value },
          {
            one: part`${{ count: value }} minute`,
            other: part`${{ count: value }} minutes`,
          },
        )}`
      }
    />
  );
}
