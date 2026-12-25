<script setup lang="ts">
import type { Track } from "@shared/types/player";
import type {
  MetadataCandidate,
  MetadataProvider,
  TrackTags,
  TagEditRequest,
} from "@shared/types/tagEditor";
import * as player from "@/core/player";
import { toast } from "@/composables/useToast";
import { dialog } from "@/composables/useDialog";
import { useSettingsStore } from "@/stores/settings";
import { handleError } from "@/utils/errors";
import { formatFileSize } from "@/utils/format";
import { formatTime } from "@/utils/time";
import IconWandSparkles from "~icons/lucide/wand-sparkles";

const props = defineProps<{ open: boolean; track: Track | null }>();
const emit = defineEmits<{
  "update:open": [value: boolean];
  saved: [updated: Track[]];
}>();

const { t } = useI18n();
const settings = useSettingsStore();

/** 文件名 */
const fileName = computed(
  () => (props.track?.cueAudioPath ?? props.track?.path)?.split(/[/\\]/).pop() ?? "",
);

/** 格式 · 大小 摘要行 */
const fileMeta = computed(() => {
  const parts: string[] = [];
  const codec = props.track?.quality?.codec;
  if (codec) parts.push(codec.toUpperCase());
  const size = props.track?.fileSize;
  if (size) parts.push(formatFileSize(size));
  return parts.join(" · ");
});

/** 文件读出的原始标签快照 */
const original = shallowRef<TrackTags | null>(null);
const loading = ref(false);
const saving = ref(false);
const matching = ref(false);
const candidates = shallowRef<MetadataCandidate[]>([]);
const candidatesVisible = ref(false);
let editorVersion = 0;
let candidateVersion = 0;

/** 表单状态 */
const form = reactive({
  title: "",
  artist: "",
  album: "",
  albumArtist: "",
  genre: "",
  year: null as number | null,
  trackNumber: null as number | null,
  discNumber: null as number | null,
  lyrics: "",
});

/** 新封面 */
const newCoverPath = ref<string | null>(null);
/** 在线封面 URL */
const newCoverUrl = ref<string | null>(null);
const newCoverPreview = ref<string | null>(null);
const matchedCoverUrl = ref<string | null>(null);
const hasReplacementCover = computed(() => !!newCoverPath.value || !!newCoverUrl.value);
const canApplyCoverToAlbum = computed(() => {
  const track = props.track;
  return (
    !!track?.path &&
    track.source === "local" &&
    !track.cuePath &&
    !!track.album?.name &&
    hasReplacementCover.value &&
    !saving.value
  );
});
const replaceCoverFromMatch = computed({
  get: () => settings.player.replaceCoverFromOnlineMatch,
  set: (value: boolean) => {
    settings.player.replaceCoverFromOnlineMatch = value;
  },
});

/**
 * 重置表单为指定标签的值
 * @param tags 要回填的标签，null 表示重置为初始状态（全空）
 */
const resetForm = (tags: TrackTags | null): void => {
  form.title = tags?.title ?? "";
  form.artist = tags?.artist ?? "";
  form.album = tags?.album ?? "";
  form.albumArtist = tags?.albumArtist ?? "";
  form.genre = tags?.genre ?? "";
  form.year = tags?.year ?? null;
  form.trackNumber = tags?.trackNumber ?? null;
  form.discNumber = tags?.discNumber ?? null;
  form.lyrics = tags?.lyrics ?? "";
  newCoverPath.value = null;
  newCoverUrl.value = null;
  newCoverPreview.value = null;
  matchedCoverUrl.value = null;
  candidates.value = [];
  candidatesVisible.value = false;
};

/** 打开时读取文件标签回填 */
watch(
  [() => props.open, () => props.track?.path, () => props.track?.cuePath] as const,
  async ([open, path, cuePath]) => {
    const version = ++editorVersion;
    matching.value = false;
    loading.value = false;
    original.value = null;
    resetForm(null);
    if (!open || !path || cuePath) return;
    loading.value = true;
    try {
      const result = await window.api.library.readTags(path);
      if (version !== editorVersion) return;
      if (!result.success || !result.data) {
        if (result.error) handleError(result.error);
        emit("update:open", false);
        return;
      }
      original.value = result.data;
      resetForm(result.data);
    } catch {
      if (version !== editorVersion) return;
      handleError("UNKNOWN");
      emit("update:open", false);
    } finally {
      if (version === editorVersion) loading.value = false;
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  editorVersion++;
});

/** 选择新封面 */
const pickCover = async (): Promise<void> => {
  const version = editorVersion;
  const result = await window.api.library.pickCoverImage();
  if (version !== editorVersion) return;
  if (!result.success || !result.data) {
    if (result.error) handleError(result.error);
    return;
  }
  newCoverPath.value = result.data.path;
  newCoverUrl.value = null;
  newCoverPreview.value = result.data.dataUrl;
};

/** 将已选封面应用到同专辑的所有本地文件 */
const applyCoverToAlbum = async (): Promise<void> => {
  const track = props.track;
  if (!canApplyCoverToAlbum.value || !track?.album?.name) return;

  const version = editorVersion;
  const result = await window.api.library.getAlbumTracks(track.album.name);
  if (version !== editorVersion) return;
  const albumTracks = (result.success ? result.data : undefined)?.filter(
    (item) => item.source === "local" && !!item.path && !item.cuePath,
  );
  if (!albumTracks?.length) return;

  const confirmed = await dialog.confirm({
    title: t("tagEditor.applyCoverToAlbumTitle"),
    content: t("tagEditor.applyCoverToAlbumConfirm", {
      album: track.album.name,
      count: albumTracks.length,
    }),
    type: "warning",
  });
  if (!confirmed || version !== editorVersion || !canApplyCoverToAlbum.value) return;

  const coverEdit = newCoverPath.value
    ? { coverPath: newCoverPath.value }
    : { coverUrl: newCoverUrl.value ?? undefined };
  saving.value = true;
  const outcomes = await player
    .saveTrackTags(albumTracks.map((item) => ({ path: item.path!, ...coverEdit })))
    .finally(() => {
      saving.value = false;
    });
  if (version !== editorVersion) return;

  const updated = outcomes?.filter((outcome) => outcome.success).length ?? 0;
  const updatedTracks = outcomes?.filter((o) => o.success && o.track).map((o) => o.track!) ?? [];
  if (updated === albumTracks.length) {
    toast.success(t("tagEditor.applyCoverToAlbumSuccess", { count: updated }));
    emit("saved", updatedTracks);
    emit("update:open", false);
  } else {
    if (updated > 0) emit("saved", updatedTracks);
    toast.error(
      t("tagEditor.applyCoverToAlbumFailed", {
        updated,
        count: albumTracks.length,
      }),
    );
  }
};

/** 在线匹配平台，初始值跟随搜索页偏好，命名与搜索页同源 */
const matchProvider = ref<MetadataProvider>("apple");
const providerOptions: { value: MetadataProvider; label: string }[] = [
  { value: "apple", label: "Apple Music" },
  { value: "spotify", label: "Spotify" },
  { value: "netease", label: "NCM" },
];

/** 用表单当前的标题和艺术家搜索本地候选 */
const handleOnlineMatch = async (): Promise<void> => {
  const keyword = `${form.title.trim()} ${form.artist.trim()}`.trim();
  if (!keyword || matching.value) return;
  const version = editorVersion;
  candidateVersion++;
  matching.value = true;
  try {
    const result = await window.api.library.searchMetadata({
      provider: matchProvider.value,
      title: form.title,
      artist: form.artist,
    });
    if (version !== editorVersion) return;
    if (!result.success || !result.data) throw new Error(result.error);
    candidates.value = result.data;
    candidatesVisible.value = result.data.length > 0;
    if (result.data.length === 0) toast.info(t("tagEditor.noMatches"));
  } catch {
    if (version === editorVersion) toast.error(t("errors.NETWORK_ERROR"));
  } finally {
    if (version === editorVersion) matching.value = false;
  }
};

const applyRemoteCover = (coverUrl: string | undefined): void => {
  if (!coverUrl || !/^https?:\/\//i.test(coverUrl)) return;
  newCoverUrl.value = coverUrl;
  newCoverPath.value = null;
  newCoverPreview.value = coverUrl;
};

/**
 * 记录在线匹配的封面，只有用户明确选择时才写入文件
 * @param coverUrl - 在线封面地址
 */
const setMatchedCover = (coverUrl: string | undefined): void => {
  if (!coverUrl || !/^https?:\/\//i.test(coverUrl)) return;
  matchedCoverUrl.value = coverUrl;
  if (replaceCoverFromMatch.value) applyRemoteCover(coverUrl);
};

/**
 * 切换是否使用在线匹配的封面
 * @param replace - 是否替换封面
 */
const setReplaceCoverFromMatch = (replace: boolean): void => {
  replaceCoverFromMatch.value = replace;
  if (replace) {
    applyRemoteCover(matchedCoverUrl.value ?? undefined);
  } else if (newCoverUrl.value) {
    newCoverUrl.value = null;
    newCoverPreview.value = null;
  }
};

/** 回填候选到表单 */
const applyCandidate = async (candidate: MetadataCandidate): Promise<void> => {
  const version = editorVersion;
  const request = ++candidateVersion;
  form.title = candidate.title;
  form.artist = candidate.artist;
  if (candidate.album) form.album = candidate.album;
  if (candidate.albumArtist) form.albumArtist = candidate.albumArtist;
  if (candidate.year !== undefined) form.year = candidate.year;
  setMatchedCover(candidate.coverUrl);

  candidatesVisible.value = false;

  const detail = await window.api.library.getMetadataDetail(candidate.provider, candidate.id);
  if (version !== editorVersion || request !== candidateVersion || saving.value) return;
  if (!detail.success || !detail.data) return;

  const data = detail.data;
  if (data.title !== undefined) form.title = data.title;
  if (data.artist !== undefined) form.artist = data.artist;
  if (data.album !== undefined) form.album = data.album;
  if (data.albumArtist !== undefined) form.albumArtist = data.albumArtist;
  if (data.genre !== undefined) form.genre = data.genre;
  if (data.year !== undefined) form.year = data.year;
  if (data.trackNumber !== undefined) form.trackNumber = data.trackNumber;
  if (data.discNumber !== undefined) form.discNumber = data.discNumber;
  if (data.lyrics !== undefined) form.lyrics = data.lyrics;
  setMatchedCover(data.coverUrl);
};

/** 文本字段 diff */
const diffText = (origValue: string | undefined, current: string): string | undefined => {
  return (origValue ?? "") === current ? undefined : current;
};

/** 数字字段 diff */
const diffNumber = (origValue: number | undefined, current: number | null): number | undefined => {
  const next = current ?? 0;
  return (origValue ?? 0) === next ? undefined : next;
};

/** 保存标签 */
const handleSave = async (): Promise<void> => {
  const track = props.track;
  const tags = original.value;
  if (!track?.path || !tags || saving.value) return;

  // 构造编辑请求，仅包含变更的字段
  const edit: TagEditRequest = {
    path: track.path,
    title: diffText(tags.title, form.title.trim()),
    artist: diffText(tags.artist, form.artist.trim()),
    album: diffText(tags.album, form.album.trim()),
    albumArtist: diffText(tags.albumArtist, form.albumArtist.trim()),
    genre: diffText(tags.genre, form.genre.trim()),
    year: diffNumber(tags.year, form.year),
    trackNumber: diffNumber(tags.trackNumber, form.trackNumber),
    discNumber: diffNumber(tags.discNumber, form.discNumber),
    lyrics: diffText(tags.lyrics, form.lyrics),
    coverPath: newCoverPath.value ?? undefined,
    coverUrl: newCoverUrl.value ?? undefined,
  };

  // 如果没有任何变更，直接关闭对话框
  const changed = Object.entries(edit).some(
    ([key, value]) => key !== "path" && value !== undefined,
  );
  if (!changed) {
    emit("update:open", false);
    return;
  }

  // 批量写入标签
  saving.value = true;
  const version = editorVersion;
  const outcomes = await player.saveTrackTags([edit]).finally(() => {
    saving.value = false;
  });
  if (version !== editorVersion) return;

  const outcome = outcomes?.[0];
  if (outcome?.success) {
    toast.success(t("tagEditor.saveSuccess"));
    const updated = outcomes?.filter((o) => o.success && o.track).map((o) => o.track!) ?? [];
    emit("saved", updated);
    emit("update:open", false);
  } else if (outcome?.error) {
    toast.error(`${t("tagEditor.saveFailed")}: ${outcome.error}`);
  }
};
</script>

<template>
  <SDialog
    :open="open"
    :title="t('tagEditor.title')"
    width="560px"
    @update:open="emit('update:open', $event)"
  >
    <div class="flex flex-col gap-4">
      <!-- 封面 -->
      <div class="flex items-stretch gap-4">
        <SImg
          :src="newCoverPreview ?? track?.cover"
          class="size-24 shrink-0 rounded-lg overflow-hidden"
        />
        <div class="flex flex-col justify-between min-w-0 py-0.5">
          <div class="flex flex-col gap-0.5 min-w-0">
            <span class="text-sm font-medium truncate" :title="fileName">{{ fileName }}</span>
            <span class="text-xs text-on-surface-variant/70 truncate" :title="track?.path">
              {{ track?.path }}
            </span>
            <span v-if="fileMeta" class="text-xs text-on-surface-variant/70">{{ fileMeta }}</span>
          </div>
          <div class="flex gap-2">
            <SButton variant="secondary" size="small" class="w-fit" @click="pickCover">
              {{ t("tagEditor.replaceCover") }}
            </SButton>
            <SButton
              variant="secondary"
              size="small"
              :disabled="!canApplyCoverToAlbum"
              @click="applyCoverToAlbum"
            >
              {{ t("tagEditor.applyCoverToAlbum") }}
            </SButton>
          </div>
        </div>
      </div>

      <!-- 在线匹配 -->
      <SCard size="small" variant="primary">
        <div class="flex items-center gap-2">
          <span class="flex-1 text-sm text-on-surface">{{ t("tagEditor.matchHint") }}</span>
          <div class="w-30 shrink-0">
            <SSelect v-model="matchProvider" :options="providerOptions" />
          </div>
          <SButton
            type="primary"
            size="small"
            class="shrink-0"
            :loading="matching"
            :disabled="!form.title.trim() && !form.artist.trim()"
            @click="handleOnlineMatch"
          >
            <template #icon><IconWandSparkles /></template>
            {{ t("tagEditor.onlineMatch") }}
          </SButton>
        </div>

        <SCheckbox
          class="mt-2"
          :checked="replaceCoverFromMatch"
          @update:checked="setReplaceCoverFromMatch"
        >
          {{ t("tagEditor.replaceCoverFromMatch") }}
        </SCheckbox>

        <!-- 候选列表在同一卡片内展开 -->
        <div v-if="candidatesVisible" class="mt-2.5 flex flex-col gap-0.5 max-h-56 overflow-y-auto">
          <div
            v-for="candidate in candidates"
            :key="`${candidate.provider}:${candidate.id}`"
            role="button"
            tabindex="0"
            :class="[
              'flex items-center gap-2.5 p-1.5 rounded-md cursor-pointer transition-colors hover:bg-on-surface/8',
              track?.duration &&
                candidate.durationMs &&
                Math.abs(track.duration - candidate.durationMs) > 20000 &&
                'opacity-45',
            ]"
            @click="applyCandidate(candidate)"
            @keydown.enter="applyCandidate(candidate)"
          >
            <SImg :src="candidate.coverUrl" class="size-10 shrink-0 rounded-md overflow-hidden" />
            <div class="flex flex-col min-w-0 flex-1">
              <span class="text-sm truncate">{{ candidate.title }}</span>
              <span class="text-xs text-on-surface-variant/70 truncate">
                {{ candidate.artist }}
                <template v-if="candidate.album">· {{ candidate.album }}</template>
              </span>
            </div>
            <span class="text-xs text-on-surface-variant/70 tabular-nums shrink-0">
              {{ candidate.durationMs ? formatTime(candidate.durationMs) : "" }}
            </span>
          </div>
        </div>
      </SCard>

      <!-- 文本标签 -->
      <div class="grid grid-cols-2 gap-3">
        <label class="flex flex-col gap-1 col-span-2">
          <span class="text-xs text-on-surface-variant">{{ t("tagEditor.fields.title") }}</span>
          <SInput v-model="form.title" />
        </label>

        <label class="flex flex-col gap-1">
          <span class="text-xs text-on-surface-variant">{{ t("tagEditor.fields.artist") }}</span>
          <SInput v-model="form.artist" />
        </label>

        <label class="flex flex-col gap-1">
          <span class="text-xs text-on-surface-variant">
            {{ t("tagEditor.fields.albumArtist") }}
          </span>
          <SInput v-model="form.albumArtist" />
        </label>

        <label class="flex flex-col gap-1">
          <span class="text-xs text-on-surface-variant">{{ t("tagEditor.fields.album") }}</span>
          <SInput v-model="form.album" />
        </label>

        <label class="flex flex-col gap-1">
          <span class="text-xs text-on-surface-variant">{{ t("tagEditor.fields.genre") }}</span>
          <SInput v-model="form.genre" />
        </label>

        <label class="flex flex-col gap-1">
          <span class="text-xs text-on-surface-variant">{{ t("tagEditor.fields.year") }}</span>
          <SNumberInput v-model="form.year" :min="0" :max="9999" />
        </label>

        <div class="grid grid-cols-2 gap-3">
          <label class="flex flex-col gap-1">
            <span class="text-xs text-on-surface-variant">
              {{ t("tagEditor.fields.trackNumber") }}
            </span>
            <SNumberInput v-model="form.trackNumber" :min="0" :max="9999" />
          </label>

          <label class="flex flex-col gap-1">
            <span class="text-xs text-on-surface-variant">
              {{ t("tagEditor.fields.discNumber") }}
            </span>
            <SNumberInput v-model="form.discNumber" :min="0" :max="999" />
          </label>
        </div>
      </div>

      <!-- 内嵌歌词 -->
      <label class="flex flex-col gap-1">
        <span class="text-xs text-on-surface-variant">{{ t("tagEditor.fields.lyrics") }}</span>
        <SInput
          v-model="form.lyrics"
          type="textarea"
          :rows="6"
          resize="vertical"
          :placeholder="t('tagEditor.lyricsPlaceholder')"
        />
      </label>
    </div>

    <template #footer>
      <SButton variant="secondary" :disabled="saving" @click="emit('update:open', false)">
        {{ t("common.cancel") }}
      </SButton>
      <SButton :loading="saving" :disabled="loading" @click="handleSave">
        {{ t("common.save") }}
      </SButton>
    </template>
  </SDialog>
</template>
