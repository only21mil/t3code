import { useAtomValue } from "@effect/atom-react";
import { createWrappedViewAtom } from "@t3tools/client-runtime/state/wrapped";
import { useSyncExternalStore } from "react";

import { subscribeAppActive } from "../lib/appState";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

const wrappedViewAtom = createWrappedViewAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  server: serverEnvironment,
});

const currentTimeZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export function useWrapped() {
  const timeZone = useSyncExternalStore(subscribeAppActive, currentTimeZone);
  return useAtomValue(wrappedViewAtom(timeZone));
}
