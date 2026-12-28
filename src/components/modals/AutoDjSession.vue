<script setup lang="ts">
import localforage from "localforage";
import type { Track } from "@shared/types/player";
import { useAutoDjStore } from "@/stores/autoDj";
import { playFrom } from "@/core/player";
import { toast } from "@/composables/useToast";

const { t } = useI18n();
const store = useAutoDjStore();
const archive = localforage.createInstance({ name: "splayer", storeName: "autoDjSessions" });
const keys = shallowRef<string[]>([]);
const selected = ref("");
const saved = shallowRef<Track[]>([]);
const tracks = computed(() => (selected.value ? saved.value : store.session));
const pending = ref(false);
const confirming = ref(false);
const options = computed(() => [
  { value: "live", label: t("autoDj.currentSet") },
  ...keys.value.map((key) => ({ value: key, label: new Date(Number(key)).toLocaleString() })),
]);

onMounted(async () => {
  try {
    keys.value = (await archive.keys()).sort().reverse();
  } catch {
    toast.error(t("autoDj.archiveError"));
  }
});

const selectSet = async (key: string): Promise<void> => {
  confirming.value = false;
  selected.value = key === "live" ? "" : key;
  saved.value = [];
  if (!selected.value) return;
  try {
    const result = await archive.getItem<Track[]>(key);
    if (selected.value === key) saved.value = result ?? [];
  } catch {
    toast.error(t("autoDj.archiveError"));
  }
};

const saveSet = async (): Promise<void> => {
  pending.value = true;
  try {
    const key = String(Date.now());
    await archive.setItem(
      key,
      store.session.map((track) => toRaw(track)),
    );
    keys.value = [key, ...keys.value];
    toast.success(t("autoDj.saved"));
  } catch {
    toast.error(t("autoDj.archiveError"));
  } finally {
    pending.value = false;
  }
};

const removeSet = async (): Promise<void> => {
  if (!confirming.value) {
    confirming.value = true;
    return;
  }
  const key = selected.value;
  pending.value = true;
  try {
    await archive.removeItem(key);
    keys.value = keys.value.filter((item) => item !== key);
    await selectSet("live");
  } catch {
    toast.error(t("autoDj.archiveError"));
  } finally {
    pending.value = false;
  }
};
</script>

<template>
  <details class="text-on-surface">
    <summary class="cursor-pointer text-sm">
      {{ t("autoDj.session") }} · {{ tracks.length }}
    </summary>
    <div class="mt-3 flex flex-col gap-2">
      <SSelect
        :options="options"
        :model-value="selected || 'live'"
        :disabled="pending"
        @update:model-value="selectSet(String($event))"
      />
      <ol class="max-h-36 overflow-y-auto text-xs">
        <li v-for="(track, i) in tracks" :key="i" class="truncate py-1">
          {{ i + 1 }}. {{ track.title }} ·
          {{ track.artists.map((artist) => artist.name).join(", ") }}
        </li>
      </ol>
      <div v-if="selected" class="flex gap-2">
        <SButton size="small" :disabled="pending || !tracks.length" @click="playFrom(tracks)">
          {{ t("autoDj.playSet") }}
        </SButton>
        <SButton size="small" variant="ghost" :disabled="pending" @click="removeSet">
          {{ t(confirming ? "autoDj.confirmDelete" : "autoDj.deleteSet") }}
        </SButton>
      </div>
      <SButton v-else size="small" :disabled="pending || !tracks.length" @click="saveSet">
        {{ t("autoDj.saveSet") }}
      </SButton>
    </div>
  </details>
</template>
