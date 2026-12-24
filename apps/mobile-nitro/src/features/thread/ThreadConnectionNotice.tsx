import { useAtomValue } from "@effect/atom-react";
import { deadlineAfter } from "@t3tools/client-runtime/clock";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { connectionIsDown } from "@t3tools/client-runtime/state/presentation";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { environmentPresentations } from "../../state/environments.ts";
import { useDeadlinePassed } from "../../state/threadList.ts";
import { threadPendingMessageAtom } from "../../state/threadOutbox.ts";
import { EnvironmentConnectionNotice } from "../../ui/EnvironmentConnectionNotice.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { reconnectEnvironment } from "../settings/EnvironmentRows.tsx";

const DOWN_NOTICE_DELAY_MS = 2_000;

/** Stands in for a thread that is not saved here once its environment has been down for a moment. */
export function ThreadConnectionNotice(props: {
  readonly threadRef: ScopedThreadRef;
  readonly left: number;
  readonly right: number;
}) {
  const { environmentId } = props.threadRef;
  const vertical = useSafeArea("top");
  const bottomInset = useBottomInset();
  const pendingMessage = useAtomValue(threadPendingMessageAtom(scopedThreadKey(props.threadRef)));
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const [showAt, setShowAt] = useState<number | null>(null);
  const down =
    presentation !== null &&
    (!presentation.entry.enabled ||
      connectionIsDown(presentation.connection.phase, showAt !== null));
  if (down !== (showAt !== null)) setShowAt(down ? deadlineAfter(DOWN_NOTICE_DELAY_MS) : null);
  const shown = useDeadlinePassed(showAt);
  // A message still waiting to be sent is drawn in the timeline.
  if (!down || !shown || pendingMessage !== null) return null;
  return (
    <View
      layout={{
        position: "absolute",
        top: vertical.top,
        left: props.left,
        right: props.right,
        bottom: bottomInset + 84,
      }}
    >
      <EnvironmentConnectionNotice
        environmentLabel={presentation.entry.target.label}
        connection={presentation.connection}
        resource="thread"
        onRetry={() => reconnectEnvironment(environmentId)}
      />
    </View>
  );
}
