import { is } from "@electron-toolkit/utils";
import { session } from "electron";
import { COMPANION_VIDEO_SCHEME } from "@shared/types/companionVideo";
import { MAIN_PARTITION } from "@main/utils/protocol";
import {
  cacheCompanionVideoFraming,
  hasCompanionVideo,
  prepareCompanionVideo,
  serveCompanionVideo,
} from "@main/services/companionVideo";
import { ipcMain } from "./trusted";

export const registerCompanionVideoIpc = (): void => {
  const devUrl = is.dev && process.env["ELECTRON_RENDERER_URL"];
  const devOrigin = devUrl ? new URL(devUrl).origin : undefined;
  session
    .fromPartition(MAIN_PARTITION)
    .protocol.handle(COMPANION_VIDEO_SCHEME, (request) => serveCompanionVideo(request, devOrigin));
  ipcMain.handle("player:hasCompanionVideo", hasCompanionVideo);
  ipcMain.handle("player:prepareCompanionVideo", (_event, refresh: unknown) =>
    prepareCompanionVideo(refresh === true),
  );
  ipcMain.handle("player:cacheCompanionVideoFraming", (_event, url: unknown, framing: unknown) =>
    cacheCompanionVideoFraming(url, framing),
  );
};
