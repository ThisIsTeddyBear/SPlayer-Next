import { ipcMain } from "./trusted";
import type {
  AutoDjDeckLoadPayload,
  AutoDjEnablePayload,
  AutoDjPrepareNextRequest,
  AutoDjTransitionRequest,
} from "@shared/types/autoDj";
import {
  analyzeForAutoDj,
  cancelPendingAutoDjAnalyses,
  clearAutoDjAnalysis,
  getCachedAutoDjAnalysis,
  getCachedAutoDjSummaries,
} from "@main/services/autoDj/analysisService";
import * as autoDjEngine from "@main/services/autoDj/engineService";

/** 注册 Auto DJ 分析与双 deck 引擎 IPC */
export const registerAutoDjIpc = (): void => {
  ipcMain.handle(
    "autoDj:analyze",
    async (
      _event,
      source: string,
      fingerprint: string,
      trackId: string,
      cueStartMs?: number,
      cueEndMs?: number,
    ) => {
      const analysis = await analyzeForAutoDj(source, fingerprint, trackId, cueStartMs, cueEndMs);
      if (!analysis) return { success: false, error: "ANALYSIS_FAILED" };
      return { success: true, data: analysis };
    },
  );

  ipcMain.handle("autoDj:getCachedAnalysis", (_event, fingerprint: string) => {
    return { success: true, data: getCachedAutoDjAnalysis(fingerprint) };
  });

  ipcMain.handle("autoDj:getSummaries", (_event, fingerprints: string[]) => {
    return {
      success: true,
      data: getCachedAutoDjSummaries(
        Array.isArray(fingerprints) ? fingerprints.filter((item) => typeof item === "string") : [],
      ),
    };
  });

  ipcMain.handle("autoDj:cancelPendingAnalyses", () => {
    cancelPendingAutoDjAnalyses();
    return { success: true };
  });

  ipcMain.handle("autoDj:clearAnalysisCache", () => {
    clearAutoDjAnalysis();
    return { success: true };
  });

  ipcMain.handle("autoDj:setArmed", (_event, armed: boolean) => {
    autoDjEngine.setArmed(Boolean(armed));
    return { success: true };
  });

  ipcMain.handle("autoDj:enable", async (_event, payload: AutoDjEnablePayload) => {
    return autoDjEngine.enable(payload);
  });

  ipcMain.handle("autoDj:disable", async () => {
    return autoDjEngine.disable();
  });

  ipcMain.handle("autoDj:loadDeck", async (_event, payload: AutoDjDeckLoadPayload) => {
    return autoDjEngine.loadDeck(payload);
  });

  ipcMain.handle("autoDj:prepareNext", async (_event, payload: AutoDjPrepareNextRequest) => {
    return autoDjEngine.prepareNext(payload);
  });

  ipcMain.handle("autoDj:scheduleTransition", (_event, plan: AutoDjTransitionRequest) => {
    return autoDjEngine.scheduleTransition(plan);
  });

  ipcMain.handle("autoDj:cancelTransition", () => {
    autoDjEngine.cancelTransition();
    return { success: true };
  });

  ipcMain.handle("autoDj:seekActive", async (_event, positionMs: number) => {
    return autoDjEngine.seekActive(positionMs);
  });

  ipcMain.handle("autoDj:getStatus", () => {
    return { success: true, data: autoDjEngine.getNativeStatus() };
  });
};
