/**
 * 下载任务镜像 store
 *
 * 启动时订阅任务变化，打开下载页时再读取历史记录。
 * 用 shallowRef 持有任务数组，进度更新只替换对应元素。
 */

import type { DownloadTask, DownloadProgress, DownloadStatus } from "@shared/types/download";
import { initDownloadResolver } from "@/services/download/resolver";
import { toast } from "@/composables/useToast";
import i18n from "@/i18n";

export const useDownloadStore = defineStore("download", () => {
  /** 是否尚未结束 */
  const isActive = (status: DownloadStatus): boolean =>
    status === "queued" || status === "downloading";

  /** 活跃队列：下载中置顶，其余按实际入队顺序 */
  const compareActive = (a: DownloadTask, b: DownloadTask): number => {
    if (a.status !== b.status) return a.status === "downloading" ? -1 : 1;
    return a.createdAt - b.createdAt;
  };

  /** 已结束历史：最新完成的在前 */
  const compareHistory = (a: DownloadTask, b: DownloadTask): number =>
    (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt);

  const activeTasks = shallowRef<DownloadTask[]>([]);
  const historyTasks = shallowRef<DownloadTask[]>([]);
  let historyLoaded = false;
  let loading: Promise<void> | undefined;

  /** 进行中任务数（侧边栏角标） */
  const activeCount = computed(() => activeTasks.value.length);

  /** 替换或插入一条任务 */
  const applyTask = (task: DownloadTask): void => {
    const active = activeTasks.value.filter((item) => item.taskId !== task.taskId);
    if (isActive(task.status)) {
      activeTasks.value = [...active, task].sort(compareActive);
      if (task.status === "queued" && historyLoaded) {
        const history = historyTasks.value;
        if (history.some((item) => item.taskId === task.taskId)) {
          historyTasks.value = history.filter((item) => item.taskId !== task.taskId);
        }
      }
      return;
    }
    activeTasks.value = active;
    if (historyLoaded) {
      const history = historyTasks.value.filter((item) => item.taskId !== task.taskId);
      historyTasks.value = [task, ...history].sort(compareHistory);
    }
  };

  /** 更新进度 */
  const applyProgress = (data: DownloadProgress): void => {
    const idx = activeTasks.value.findIndex((item) => item.taskId === data.taskId);
    if (idx === -1) return;
    const next = activeTasks.value.slice();
    next[idx] = { ...next[idx], received: data.received, total: data.total };
    activeTasks.value = next;
  };

  let changes: Map<string, DownloadTask> | undefined;
  const unsubscribers = [
    initDownloadResolver(),
    window.api.download.onState((task) => {
      changes?.set(task.taskId, task);
      applyTask(task);
    }),
    window.api.download.onProgress(applyProgress),
  ];

  /** 读取历史期间收到的状态和进度优先于旧快照。 */
  const init = (): Promise<void> => {
    if (historyLoaded) return Promise.resolve();
    if (loading) return loading;
    changes = new Map();
    loading = window.api.download
      .list()
      .then((tasks) => {
        const latest = new Map(tasks.map((task) => [task.taskId, task]));
        changes?.forEach((task, id) => latest.set(id, task));
        for (const task of activeTasks.value) latest.set(task.taskId, task);
        const all = [...latest.values()];
        activeTasks.value = all.filter((task) => isActive(task.status)).sort(compareActive);
        historyTasks.value = all.filter((task) => !isActive(task.status)).sort(compareHistory);
        historyLoaded = true;
      })
      .catch((error) => console.error("[download] list failed", error))
      .finally(() => {
        changes = undefined;
        loading = undefined;
      });
    return loading;
  };

  const cancel = (taskId: string): void => void window.api.download.cancel(taskId);

  const remove = async (taskId: string): Promise<void> => {
    try {
      await window.api.download.remove(taskId);
      activeTasks.value = activeTasks.value.filter((item) => item.taskId !== taskId);
      historyTasks.value = historyTasks.value.filter((item) => item.taskId !== taskId);
    } catch (error) {
      console.error("[download] remove failed", error);
      toast.error(i18n.global.t("download.deleteFailed"));
    }
  };

  const clearFinished = async (): Promise<void> => {
    const previous = new Set(historyTasks.value);
    try {
      await window.api.download.clearFinished();
      historyTasks.value = historyTasks.value.filter((task) => !previous.has(task));
    } catch (error) {
      console.error("[download] clear failed", error);
      toast.error(i18n.global.t("download.clearFailed"));
    }
  };

  onScopeDispose(() => {
    for (const off of unsubscribers) off();
    unsubscribers.length = 0;
  });

  return { activeTasks, historyTasks, activeCount, init, cancel, remove, clearFinished };
});
