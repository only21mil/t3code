import { useMessages } from "gt-react";

import { useNowSecond } from "../../hooks/useNowSecond";
import { scheduledRelativeLabel } from "./scheduledTasksSettings.logic";

export function ScheduledRelativeLabel(props: { value: string | null }) {
  const messages = useMessages();
  const nowMs = useNowSecond();
  return scheduledRelativeLabel(props.value, nowMs, messages);
}
