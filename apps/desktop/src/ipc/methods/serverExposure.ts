import {
  DesktopServerExposureModeSchema,
  DesktopServerExposureStateSchema,
} from "@t3tools/contracts/ipc";
import { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopNetworkInterfaces from "../../backend/DesktopNetworkInterfaces.ts";
import { openFirewallForPhone as openFirewall } from "../../backend/phoneFirewall.ts";
import * as DesktopServerExposure from "../../backend/DesktopServerExposure.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const SetTailscaleServeEnabledInput = Schema.Struct({
  enabled: Schema.Boolean,
  port: Schema.optionalKey(Schema.Number),
});

export const getServerExposureState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_SERVER_EXPOSURE_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopServerExposureStateSchema,
  handler: Effect.fn("desktop.ipc.serverExposure.getState")(function* () {
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    return yield* serverExposure.getState;
  }),
});

export const setServerExposureMode = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_SERVER_EXPOSURE_MODE_CHANNEL,
  payload: DesktopServerExposureModeSchema,
  result: DesktopServerExposureStateSchema,
  handler: Effect.fn("desktop.ipc.serverExposure.setMode")(function* (mode, event) {
    const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    const change = yield* serverExposure.setMode(mode);
    if (change.requiresRelaunch) {
      // Chromium writes local storage lazily; what the page noted for after the restart must land.
      if (event) Electron.webContents.fromId(event.sender.id)?.session.flushStorageData();
      yield* lifecycle.relaunch(`serverExposureMode=${mode}`);
    }
    return change.state;
  }),
});

/** T5 Code: lets phones on this network through the Linux firewall before a pairing QR shows. */
export const openFirewallForPhone = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_FIREWALL_FOR_PHONE_CHANNEL,
  payload: Schema.Void,
  result: Schema.Literals(["open", "blocked"]),
  handler: Effect.fn("desktop.ipc.serverExposure.openFirewallForPhone")(function* () {
    const { platform } = yield* DesktopEnvironment.DesktopEnvironment;
    const { endpointUrl } = yield* (yield* DesktopServerExposure.DesktopServerExposure).getState;
    if (platform !== "linux" || endpointUrl === null) return "open" as const;
    const url = new URL(endpointUrl);
    const interfaces = yield* (yield* DesktopNetworkInterfaces.DesktopNetworkInterfaces).read;
    const cidr = Object.values(interfaces)
      .flatMap((entries) => entries ?? [])
      .find((entry) => entry.address === url.hostname)?.cidr;
    if (!cidr) return "open" as const;
    const port = Number(url.port || 80);
    return yield* Effect.promise(() => openFirewall({ cidr, port }));
  }),
});

export const setTailscaleServeEnabled = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_TAILSCALE_SERVE_ENABLED_CHANNEL,
  payload: SetTailscaleServeEnabledInput,
  result: DesktopServerExposureStateSchema,
  handler: Effect.fn("desktop.ipc.serverExposure.setTailscaleServeEnabled")(function* (input) {
    const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    const change = yield* serverExposure.setTailscaleServeEnabled(input);
    if (change.requiresRelaunch) {
      yield* lifecycle.relaunch(
        change.state.tailscaleServeEnabled ? "tailscale-serve-enabled" : "tailscale-serve-disabled",
      );
    }
    return change.state;
  }),
});

export const getAdvertisedEndpoints = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_ADVERTISED_ENDPOINTS_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(AdvertisedEndpoint),
  handler: Effect.fn("desktop.ipc.serverExposure.getAdvertisedEndpoints")(function* () {
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    return yield* serverExposure.getAdvertisedEndpoints;
  }),
});
