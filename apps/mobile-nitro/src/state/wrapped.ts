import { useAtomValue } from "@effect/atom-react";
import { createWrappedViewAtom } from "@t3tools/client-runtime/state/wrapped";
import { useSyncExternalStore } from "react";

import { onAppStateChange } from "../platform/deviceSignals.ts";
import { environmentPresentations } from "./environments.ts";
import { environmentSession, serverEnvironment } from "./server.ts";

const wrappedViewAtom = createWrappedViewAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  server: serverEnvironment,
});

const currentTimeZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const subscribeAppActive = (onActive: () => void) =>
  onAppStateChange((state) => {
    if (state === "active") onActive();
  });

export function useWrapped() {
  const timeZone = useSyncExternalStore(subscribeAppActive, currentTimeZone);
  return useAtomValue(wrappedViewAtom(timeZone));
}
