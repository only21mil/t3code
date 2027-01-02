import { RegistryContext } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const originalTz = process.env.TZ;

function restoreTz() {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
}

describe("useWrapped time zone", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    restoreTz();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reads the current time zone instead of the import-time value", async () => {
    const fakeDocument = Object.assign(new EventTarget(), {
      visibilityState: "visible" as DocumentVisibilityState,
    });
    const fakeWindow = Object.assign(new EventTarget(), { document: fakeDocument });
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("window", fakeWindow);

    const calls: string[] = [];
    const runtime = await import("@t3tools/client-runtime/state/wrapped");
    vi.spyOn(runtime, "createWrappedViewAtom").mockReturnValue(((timeZone: string) => {
      calls.push(timeZone);
      return Atom.make(timeZone);
    }) as unknown as ReturnType<typeof runtime.createWrappedViewAtom>);

    process.env.TZ = "America/New_York";
    const { useWrapped } = await import("./wrapped");
    const registry = AtomRegistry.make();

    process.env.TZ = "Asia/Tokyo";
    function Probe() {
      const view = useWrapped();
      return String(view);
    }

    const html = renderToStaticMarkup(
      createElement(RegistryContext.Provider, { value: registry }, createElement(Probe)),
    );
    expect(html).toBe("Asia/Tokyo");
    expect(calls).toEqual(["Asia/Tokyo"]);
  });

  it("falls back to UTC when Intl reports an empty time zone", async () => {
    const runtime = await import("@t3tools/client-runtime/state/wrapped");
    vi.spyOn(runtime, "createWrappedViewAtom").mockReturnValue(((timeZone: string) =>
      Atom.make(timeZone)) as unknown as ReturnType<typeof runtime.createWrappedViewAtom>);

    const { useWrapped } = await import("./wrapped");
    const RealDateTimeFormat = Intl.DateTimeFormat;
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function () {
      const instance = new RealDateTimeFormat();
      return {
        ...instance,
        resolvedOptions: () => ({ ...instance.resolvedOptions(), timeZone: "" }),
      };
    } as unknown as typeof Intl.DateTimeFormat);

    const registry = AtomRegistry.make();
    function Probe() {
      return String(useWrapped());
    }

    const html = renderToStaticMarkup(
      createElement(RegistryContext.Provider, { value: registry }, createElement(Probe)),
    );
    expect(html).toBe("UTC");
  });
});
