import {
  hasThreadLinks,
  parseThreadLinks,
  type ParsedThreadLinks,
} from "@t3tools/shared/threadLinks";
import { parseUrl } from "@t3tools/shared/url";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

const SLICE_MS = 4;
const empty = Atom.make<ParsedThreadLinks | null>(null);

// A lease can disappear during reconnect. Keep the message server's last origin until
// a different one is known, without invalidating mounted messages for token changes.
export const threadLinkOriginsAtom = Atom.family(
  (connection: Atom.Atom<Option.Option<{ readonly httpBaseUrl: string }>> | null) =>
    Atom.make((get): ReadonlyArray<string> => {
      if (!connection) return [];
      const previous = Option.getOrElse(get.self<ReadonlyArray<string>>(), () => []);
      const server = get(connection);
      if (Option.isNone(server)) return previous;
      const origin = parseUrl(server.value.httpBaseUrl)?.origin;
      return origin === previous[0] ? previous : origin ? [origin] : [];
    }),
);

/** Scope the parse to the mounted message. A global family would retain every streamed prefix on Hermes. */
export function createThreadLinksAtom(markdown: string, origins: ReadonlyArray<string>) {
  if (!hasThreadLinks(markdown, origins)) return empty;
  return Atom.make(
    Effect.gen(function* () {
      const task = parseThreadLinks(markdown, origins);
      let deadline = performance.now() + SLICE_MS;
      let step = task.next();
      while (!step.done) {
        if (performance.now() >= deadline) {
          // Yield to the native event loop. A microtask would still block the next paint.
          yield* Effect.sleep(1);
          deadline = performance.now() + SLICE_MS;
        }
        step = task.next();
      }
      return step.value;
    }),
  ).pipe(
    Atom.setIdleTTL(0),
    Atom.map((result) => AsyncResult.getOrElse(result, () => null)),
  );
}
