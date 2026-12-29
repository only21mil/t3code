import * as NodeEvents from "node:events";
import { DBusError, Message, MessageType, Variant, type MessageBus } from "dbus-next";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { PortalCaptureShortcut, portalShortcutTrigger } from "./PortalCaptureShortcut.ts";

const chord = {
  key: "2",
  modKey: true,
  ctrlKey: false,
  altKey: false,
  shiftKey: true,
  metaKey: false,
};
const root = "/org/freedesktop/portal/desktop";
const portal = "org.freedesktop.portal.GlobalShortcuts";
const clients: PortalCaptureShortcut[] = [];
type Shortcut = [string, { description?: Variant<string>; trigger_description?: Variant<string> }];

class FakeBus extends NodeEvents.EventEmitter {
  calls: Message[] = [];
  sends: Message[] = [];
  disconnect = vi.fn();
  registryError: Error | undefined;
  version = 2;
  autoBind = true;
  actualLabel = "Ctrl+Shift+2";
  bindStatus = 0;
  session = "";
  requestPath = "";
  boundId = "";
  foreignHandle = false;
  owner = ":1.2";
  registeredOwners = new Set<string>();
  onStartService: (() => number | Promise<number>) | undefined;
  onRegister: ((message: Message) => void | Promise<void>) | undefined;

  send(message: Message) {
    this.sends.push(message);
  }
  signal(
    iface: string,
    member: string,
    path: string,
    body: unknown[],
    sender = this.owner,
    signature = "",
  ) {
    this.emit(
      "message",
      new Message({
        type: MessageType.SIGNAL,
        sender,
        interface: iface,
        member,
        path,
        body,
        signature,
      }),
    );
  }
  response(path: string, status: number, results: Record<string, Variant<unknown>>) {
    this.signal("org.freedesktop.portal.Request", "Response", path, [status, results]);
  }
  respondBind(status = this.bindStatus) {
    this.response(this.requestPath, status, {
      shortcuts: new Variant("a(sa{sv})", [
        [
          this.boundId,
          {
            description: new Variant("s", "Capture a window"),
            trigger_description: new Variant("s", this.actualLabel),
          },
        ],
      ]),
    });
  }
  activate(id = this.boundId, session = this.session, sender = this.owner) {
    this.signal(portal, "Activated", root, [session, id, 1, {}], sender, "osta{sv}");
  }
  async call(message: Message) {
    this.calls.push(message);
    const reply = (body: unknown[] = []) =>
      new Message({
        type: MessageType.METHOD_RETURN,
        replySerial: "1",
        destination: ":1.23",
        body,
      });
    if (message.member === "StartServiceByName") {
      if (this.onStartService) return reply([await this.onStartService()]);
      if (this.owner) return reply([2]);
      throw new DBusError(
        "org.freedesktop.DBus.Error.ServiceUnknown",
        "The name org.freedesktop.portal.Desktop was not provided by any .service files",
      );
    }
    if (message.member === "Register") {
      if (this.onRegister) await this.onRegister(message);
      if (this.registryError) throw this.registryError;
      if (
        !this.owner ||
        (message.destination !== "org.freedesktop.portal.Desktop" &&
          message.destination !== this.owner)
      ) {
        throw new DBusError(
          "org.freedesktop.DBus.Error.ServiceUnknown",
          "The name org.freedesktop.portal.Desktop was not provided by any .service files",
        );
      }
      if (this.registeredOwners.has(this.owner)) {
        throw new DBusError(
          "org.freedesktop.portal.Error.Failed",
          "Connection already associated with an application ID",
        );
      }
      this.registeredOwners.add(this.owner);
      return reply();
    }
    if (message.member === "GetNameOwner") {
      if (!this.owner) {
        throw new DBusError(
          "org.freedesktop.DBus.Error.NameHasNoOwner",
          "Could not get owner of name 'org.freedesktop.portal.Desktop': no such name",
        );
      }
      return reply([this.owner]);
    }
    if (message.member === "Get") return reply([new Variant("u", this.version)]);
    if (
      message.member === "AddMatch" ||
      message.member === "RemoveMatch" ||
      message.member === "ConfigureShortcuts"
    )
      return reply();
    const options = message.body.at(-1) as Record<string, Variant<string>>;
    const path = `${root}/request/1_23/${options.handle_token!.value}`;
    if (message.member === "CreateSession") {
      this.session = `${root}/session/1_23/${options.session_handle_token!.value}`;
      this.response(path, 0, {
        session_handle: new Variant(
          "s",
          this.foreignHandle ? `${root}/session/9_9/other` : this.session,
        ),
      });
    } else if (message.member === "BindShortcuts") {
      this.boundId = (message.body[1] as Shortcut[])[0]![0];
      this.requestPath = path;
      this.emit("bind");
      if (this.autoBind) this.respondBind();
    } else throw new Error(`Unexpected call: ${message.member}`);
    return reply([path]);
  }
}

function start(bus = new FakeBus(), shortcut = chord, managedByHyprland = false) {
  const capture = vi.fn();
  const changed = vi.fn();
  const client = new PortalCaptureShortcut(
    "com.t3tools.T3Code",
    shortcut,
    capture,
    changed,
    bus as unknown as MessageBus,
    managedByHyprland,
  );
  clients.push(client);
  return { bus, client, capture, changed };
}

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("accepts Hyprland's action-only binding without claiming the keys are reserved", async () => {
  const bus = new FakeBus();
  bus.actualLabel = "";
  const { client, capture } = start(bus, chord, true);
  await client.ready;
  expect(client.state).toMatchObject({
    shortcutRegistered: false,
    shortcutActionRegistered: true,
    shortcutPending: false,
    shortcutCanRetry: false,
  });
  expect(bus.boundId).toBe("capture-window");
  expect(bus.calls.find((call) => call.member === "BindShortcuts")?.body[1]).toEqual([
    ["capture-window", { description: new Variant("s", "Capture a window") }],
  ]);
  bus.activate("wrong");
  bus.activate(bus.boundId, bus.session, ":1.999");
  expect(capture).not.toHaveBeenCalled();
  bus.activate();
  expect(capture).toHaveBeenCalledOnce();
  await expect(client.configure()).rejects.toThrow("Hyprland config");
  bus.signal(portal, "ShortcutsChanged", root, [bus.session, []]);
  bus.activate();
  expect(capture).toHaveBeenCalledOnce();
  expect(client.state.shortcutActionRegistered).toBe(false);
});

it.each([
  ["2", "CTRL+SHIFT+2"],
  ["f12", "CTRL+SHIFT+F12"],
  ["pageup", "CTRL+SHIFT+Page_Up"],
])("encodes %s as an XDG shortcut", (key, expected) => {
  expect(portalShortcutTrigger({ ...chord, key })).toBe(expected);
});

it("does not call submission approval, then reads the actual assigned shortcut", async () => {
  const bus = new FakeBus();
  bus.autoBind = false;
  bus.actualLabel = "Ctrl+Shift+7";
  const binding = NodeEvents.EventEmitter.once(bus, "bind");
  const { client } = start(bus);
  await binding;
  expect(client.state.shortcutRegistered).toBe(false);
  expect(client.state.shortcutPending).toBe(true);
  bus.respondBind();
  await client.ready;
  expect(client.state).toMatchObject({
    shortcutRegistered: true,
    shortcutPending: false,
    shortcutLabel: "Ctrl+Shift+7",
  });
});

it("binds only the requested shortcut with a stable ID across sessions", async () => {
  const first = start();
  await first.client.ready;
  first.client.close();
  const { bus, client, capture } = start();
  await client.ready;
  expect(bus.boundId).toBe(first.bus.boundId);
  const binds = bus.calls.filter((call) => call.member === "BindShortcuts");
  expect(binds).toHaveLength(1);
  expect(binds[0]!.body[1]).toEqual([
    [
      bus.boundId,
      {
        description: new Variant("s", "Capture a window"),
        preferred_trigger: new Variant("s", "CTRL+SHIFT+2"),
      },
    ],
  ]);
  bus.activate();
  expect(capture).toHaveBeenCalledOnce();
  const portalCalls = bus.calls.filter((call) => call.destination !== "org.freedesktop.DBus");
  expect(portalCalls[0]?.member).toBe("Register");
  expect(portalCalls[0]?.destination).toBe(bus.owner);
});

it("replaces a binding without restarting the application and stops the old callback", async () => {
  const first = start();
  await first.client.ready;
  first.client.close();
  const next = start(new FakeBus(), { ...chord, key: "8" });
  await next.client.ready;
  expect(next.bus.boundId).not.toBe(first.bus.boundId);
  expect(next.bus.calls.find((call) => call.member === "BindShortcuts")?.body[1]).toEqual([
    [
      next.bus.boundId,
      {
        description: new Variant("s", "Capture a window"),
        preferred_trigger: new Variant("s", "CTRL+SHIFT+8"),
      },
    ],
  ]);
  first.bus.activate();
  next.bus.activate();
  expect(first.capture).not.toHaveBeenCalled();
  expect(next.capture).toHaveBeenCalledOnce();
  expect(
    first.bus.sends.some(
      (message) =>
        message.interface === "org.freedesktop.portal.Session" && message.member === "Close",
    ),
  ).toBe(true);
});

it.each([1])(
  "reports denied/cancelled response %s and offers the desktop permissions UI",
  async (status) => {
    const bus = new FakeBus();
    bus.bindStatus = status;
    const { client, capture } = start(bus);
    await client.ready;
    expect(client.state.shortcutRegistered).toBe(false);
    expect(client.state.shortcutPending).toBe(false);
    expect(client.state.shortcutCanRetry).toBe(true);
    expect(client.state.shortcutMessage).toContain("wasn't granted");
    bus.activate();
    expect(capture).not.toHaveBeenCalled();
    await client.configure();
    expect(bus.calls.at(-1)?.member).toBe("ConfigureShortcuts");
  },
);

it("captures on older portals without offering an unsupported permission dialog", async () => {
  const bus = new FakeBus();
  bus.version = 1;
  const { client, capture } = start(bus);
  await client.ready;
  expect(client.state).toMatchObject({ shortcutRegistered: true, shortcutCanRetry: false });
  bus.activate();
  expect(capture).toHaveBeenCalledOnce();
  bus.signal(portal, "ShortcutsChanged", root, [bus.session, []]);
  expect(client.state).toMatchObject({
    shortcutRegistered: false,
    shortcutCanRetry: false,
    shortcutMessage: "No shortcut is assigned. Choose one in your desktop's shortcut settings.",
  });
  bus.signal("org.freedesktop.portal.Session", "Closed", bus.session, []);
  expect(client.hasSession).toBe(false);
  expect(client.state.shortcutCanRetry).toBe(true);
});

it("waits cleanly across an ownerless portal restart gap and removes the stale sender match", async () => {
  const { bus, client, capture } = start(new FakeBus(), chord, true);
  await client.ready;
  const ownerChanged = (from: string, to: string) =>
    bus.signal(
      "org.freedesktop.DBus",
      "NameOwnerChanged",
      "/org/freedesktop/DBus",
      ["org.freedesktop.portal.Desktop", from, to],
      "org.freedesktop.DBus",
    );
  const oldSession = bus.session;
  bus.owner = "";
  ownerChanged(":1.2", "");
  await vi.waitFor(() =>
    expect(bus.calls.filter((call) => call.member === "StartServiceByName")).toHaveLength(1),
  );
  expect(bus.disconnect).not.toHaveBeenCalled();
  expect(client.hasSession).toBe(false);
  expect(client.state).toMatchObject({
    shortcutRegistered: false,
    shortcutActionRegistered: false,
    shortcutPending: true,
  });
  expect(bus.calls.filter((call) => call.member === "GetNameOwner")).toHaveLength(1);
  expect(
    bus.calls.filter((call) => call.member === "RemoveMatch").map((call) => call.body[0]),
  ).toEqual(["type='signal',sender=':1.2',path_namespace='/org/freedesktop/portal/desktop'"]);
  bus.activate(bus.boundId, oldSession, ":1.2");
  expect(capture).not.toHaveBeenCalled();

  bus.owner = ":1.3";
  ownerChanged("", ":1.3");
  await vi.waitFor(() => expect(client.state.shortcutActionRegistered).toBe(true));
  expect(bus.disconnect).not.toHaveBeenCalled();
  expect(bus.calls.filter((call) => call.member === "CreateSession")).toHaveLength(2);
  expect(
    bus.calls.filter((call) => call.member === "AddMatch").map((call) => call.body[0]),
  ).toEqual([
    "type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0='org.freedesktop.portal.Desktop'",
    "type='signal',sender=':1.2',path_namespace='/org/freedesktop/portal/desktop'",
    "type='signal',sender=':1.3',path_namespace='/org/freedesktop/portal/desktop'",
  ]);
  bus.activate();
  expect(capture).toHaveBeenCalledOnce();
});

it("D-Bus-activates a stopped portal on ownerless exit and bounds wait when activation fails", async () => {
  vi.useFakeTimers();
  const bus = new FakeBus();
  const { client, capture } = start(bus);
  await client.ready;
  const ownerChanged = (from: string, to: string) =>
    bus.signal(
      "org.freedesktop.DBus",
      "NameOwnerChanged",
      "/org/freedesktop/DBus",
      ["org.freedesktop.portal.Desktop", from, to],
      "org.freedesktop.DBus",
    );

  // Crashed Type=dbus portal is brought back by StartServiceByName.
  bus.onStartService = () => {
    bus.owner = ":1.3";
    ownerChanged("", ":1.3");
    return 1;
  };
  bus.owner = "";
  ownerChanged(":1.2", "");
  await vi.waitFor(() => expect(client.state.shortcutRegistered).toBe(true));
  expect(bus.calls.filter((call) => call.member === "StartServiceByName")).toHaveLength(1);
  bus.activate();
  expect(capture).toHaveBeenCalledOnce();

  // If the portal cannot be activated, bounded wait ends in a retryable state without disconnecting.
  bus.onStartService = undefined;
  bus.owner = "";
  ownerChanged(":1.3", "");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(bus.disconnect).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  expect(client.state).toMatchObject({
    shortcutRegistered: false,
    shortcutPending: false,
    shortcutCanRetry: true,
  });

  // Still recovers automatically if the portal starts later.
  bus.owner = ":1.4";
  ownerChanged("", ":1.4");
  await vi.waitFor(() => expect(client.state.shortcutRegistered).toBe(true));
  bus.activate();
  expect(capture).toHaveBeenCalledTimes(2);
});

it("keeps the bus open and recovers when the portal is absent at initial startup", async () => {
  vi.useFakeTimers();
  const bus = new FakeBus();
  bus.owner = "";
  const { client, capture } = start(bus);
  await client.ready;
  expect(bus.disconnect).not.toHaveBeenCalled();
  expect(client.state.shortcutPending).toBe(true);
  expect(bus.calls.filter((call) => call.member === "StartServiceByName")).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(10_000);
  expect(client.state).toMatchObject({
    shortcutRegistered: false,
    shortcutPending: false,
    shortcutCanRetry: true,
  });
  expect(bus.disconnect).not.toHaveBeenCalled();

  bus.owner = ":1.2";
  bus.signal(
    "org.freedesktop.DBus",
    "NameOwnerChanged",
    "/org/freedesktop/DBus",
    ["org.freedesktop.portal.Desktop", "", ":1.2"],
    "org.freedesktop.DBus",
  );
  await vi.waitFor(() => expect(client.state.shortcutRegistered).toBe(true));
  bus.activate();
  expect(capture).toHaveBeenCalledOnce();
});

it("targets the unique portal owner for Register so rapid owner handoff never sends duplicate Register", async () => {
  const bus = new FakeBus();
  const { client, capture } = start(bus);
  await client.ready;
  const ownerChanged = (from: string, to: string) =>
    bus.signal(
      "org.freedesktop.DBus",
      "NameOwnerChanged",
      "/org/freedesktop/DBus",
      ["org.freedesktop.portal.Desktop", from, to],
      "org.freedesktop.DBus",
    );

  // Replace :1.3 with :1.4 right as Register for :1.3 is dispatched.
  let swapped = false;
  bus.onRegister = (message) => {
    if (!swapped && message.destination === ":1.3") {
      swapped = true;
      bus.owner = ":1.4";
      ownerChanged(":1.3", ":1.4");
    }
  };
  bus.owner = ":1.3";
  ownerChanged(":1.2", ":1.3");
  await vi.waitFor(() =>
    expect(bus.calls.filter((call) => call.member === "CreateSession")).toHaveLength(2),
  );
  await vi.waitFor(() => expect(client.state.shortcutRegistered).toBe(true));
  expect(swapped).toBe(true);
  expect(bus.disconnect).not.toHaveBeenCalled();
  expect(
    bus.calls.filter((call) => call.member === "Register").map((call) => call.destination),
  ).toEqual([":1.2", ":1.3", ":1.4"]);
  bus.activate();
  expect(capture).toHaveBeenCalledOnce();
});

it("recovers from transient NameHasNoOwner during reconnect and atomic owner handoff", async () => {
  vi.stubEnv("FLATPAK_ID", "com.t3tools.T3Code");
  const { bus, client, capture } = start();
  await client.ready;
  const ownerChanged = (from: string, to: string) =>
    bus.signal(
      "org.freedesktop.DBus",
      "NameOwnerChanged",
      "/org/freedesktop/DBus",
      ["org.freedesktop.portal.Desktop", from, to],
      "org.freedesktop.DBus",
    );

  // Portal drops, then briefly claims :1.3 which exits before GetNameOwner answers.
  bus.owner = "";
  ownerChanged(":1.2", "");
  ownerChanged("", ":1.3");
  await vi.waitFor(() =>
    expect(bus.calls.filter((call) => call.member === "GetNameOwner")).toHaveLength(2),
  );
  expect(bus.disconnect).not.toHaveBeenCalled();
  expect(client.state.shortcutPending).toBe(true);

  // Portal comes back stably as :1.4.
  bus.owner = ":1.4";
  ownerChanged("", ":1.4");
  await vi.waitFor(() => expect(client.state.shortcutRegistered).toBe(true));
  bus.activate();
  expect(capture).toHaveBeenCalledOnce();

  // Atomic replacement :1.4 -> :1.5 removes :1.4's match and immediately rebinds.
  bus.owner = ":1.5";
  ownerChanged(":1.4", ":1.5");
  await vi.waitFor(() =>
    expect(bus.calls.filter((call) => call.member === "CreateSession")).toHaveLength(3),
  );
  await vi.waitFor(() => expect(client.state.shortcutRegistered).toBe(true));
  expect(
    bus.calls.filter((call) => call.member === "RemoveMatch").map((call) => call.body[0]),
  ).toEqual([
    "type='signal',sender=':1.2',path_namespace='/org/freedesktop/portal/desktop'",
    "type='signal',sender=':1.4',path_namespace='/org/freedesktop/portal/desktop'",
  ]);
  bus.activate();
  expect(capture).toHaveBeenCalledTimes(2);
});

it("recovers when the portal restarts while waiting for BindShortcuts consent", async () => {
  const bus = new FakeBus();
  bus.autoBind = false;
  const binding = NodeEvents.EventEmitter.once(bus, "bind");
  const { client, capture } = start(bus);
  await binding;

  bus.owner = "";
  bus.signal(
    "org.freedesktop.DBus",
    "NameOwnerChanged",
    "/org/freedesktop/DBus",
    ["org.freedesktop.portal.Desktop", ":1.2", ""],
    "org.freedesktop.DBus",
  );
  await Promise.resolve();
  expect(bus.disconnect).not.toHaveBeenCalled();
  expect(client.state.shortcutPending).toBe(true);

  bus.autoBind = true;
  bus.owner = ":1.3";
  bus.signal(
    "org.freedesktop.DBus",
    "NameOwnerChanged",
    "/org/freedesktop/DBus",
    ["org.freedesktop.portal.Desktop", "", ":1.3"],
    "org.freedesktop.DBus",
  );
  await vi.waitFor(() => expect(client.state.shortcutRegistered).toBe(true));
  bus.activate();
  expect(capture).toHaveBeenCalledOnce();
});

it("accepts old portals without Registry but does not ignore permission denial", async () => {
  const bus = new FakeBus();
  bus.registryError = new DBusError("org.freedesktop.DBus.Error.UnknownMethod", "Old portal");
  const first = start(bus);
  await first.client.ready;
  expect(first.client.state.shortcutRegistered).toBe(true);
  const denied = new FakeBus();
  denied.registryError = new DBusError(
    "org.freedesktop.portal.Error.NotAllowed",
    "App is not allowed",
  );
  const second = start(denied);
  await second.client.ready;
  expect(second.client.state.shortcutRegistered).toBe(false);
  expect(denied.calls.some((call) => call.member === "CreateSession")).toBe(false);
});
