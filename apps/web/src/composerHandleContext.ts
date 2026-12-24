import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { createContext, use } from "react";
import type { ChatComposerHandle } from "./components/chat/ChatComposer";
import type { DraftId } from "./composerDraftStore";

export type ComposerHandleRef = React.RefObject<ChatComposerHandle | null>;

export const ComposerHandleContext = createContext<ComposerHandleRef | null>(null);

export function useComposerHandleContext(): ComposerHandleRef | null {
  return use(ComposerHandleContext);
}

/** A thread's message box while it is on screen, for text sent to it from outside its chat view. */
export const shownComposerAtom = Atom.family((threadKey: string) =>
  Atom.make<{
    readonly composerRef: ComposerHandleRef;
    readonly draftTarget: ScopedThreadRef | DraftId;
  } | null>(null).pipe(Atom.keepAlive, Atom.withLabel(`chat:shown-composer:${threadKey}`)),
);
