import type { LyricLine, LyricWord } from "../types/lyrics";

/**
 * Get plain text content of a single word/syllable (automatically handles trailing space).
 * @param word - Lyric word node
 * @returns Word text with handled trailing space
 */
export const getWordText = (word?: LyricWord | null): string => {
  if (!word) return "";
  return word.word + (word.endsWithSpace && !/\s$/.test(word.word) ? " " : "");
};

/**
 * Get transliteration/romaji text of a single word (automatically handles trailing space).
 * @param word - Lyric word node
 * @returns Romaji text with handled trailing space
 */
export const getWordRomaji = (word?: LyricWord | null): string => {
  if (!word?.romanWord) return "";
  return word.romanWord + (word.endsWithSpace && !/\s$/.test(word.romanWord) ? " " : "");
};

/**
 * Extract plain text of a lyric line (concatenates words and preserves inter-word spaces).
 * @param line - Lyric line data
 * @returns Complete plain text content
 */
export const getLineText = (line?: LyricLine | null): string => {
  if (!line?.words || line.words.length === 0) return "";
  return line.words.map(getWordText).join("");
};

/**
 * Extract transliteration/romaji text of a lyric line.
 * Prefers line-level romanLyric; falls back to concatenating word-level romaji with spacing.
 * @param line - Lyric line data
 * @returns Combined transliteration text
 */
export const getLineRomaji = (line?: LyricLine | null): string => {
  if (!line) return "";
  if (line.romanLyric) return line.romanLyric;
  if (!line.words || line.words.length === 0) return "";
  return line.words.map(getWordRomaji).join("");
};

const hasSegmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter !== "undefined";
let graphemeSegmenter: Intl.Segmenter | undefined;

/**
 * 将文本拆分为 Unicode 扩展字形簇（Grapheme Clusters）
 * 保证印地语/旁遮普语等复杂文字的变音符号（matra）、合字不被断开
 * @param text - 待拆分文本
 * @returns 字形簇字符串数组
 */
export const splitGraphemes = (text: string): string[] => {
  if (!text) return [];
  if (hasSegmenter) {
    graphemeSegmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
    return Array.from(graphemeSegmenter.segment(text), (s) => s.segment);
  }
  return Array.from(text);
};

/**
 * 合并切在字形簇内部的计时片段，避免独立渲染时附标或合字脱离正文。
 * @param words - 歌词计时片段
 * @returns 保留完整字形簇的片段
 */
export const joinSplitLyricGraphemes = (words: LyricWord[]): LyricWord[] => {
  if (!hasSegmenter || words.length < 2 || !words.some(({ word }) => /\p{M}/u.test(word))) {
    return words;
  }

  const texts = words.map(getWordText);
  graphemeSegmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const segments = graphemeSegmenter.segment(texts.join(""));
  let joined: LyricWord[] | undefined;
  let offset = texts[0].length;
  let previousTextIndex = 0;

  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    const text = texts[i];
    const segment = segments.containing(offset);
    if (word.word && segment && segment.index < offset && !/\s$/.test(texts[previousTextIndex])) {
      joined ??= words.slice(0, i);
      const count = i - previousTextIndex;
      const index = joined.length - count;
      const previous = joined[index];
      joined.splice(index, count, {
        ...previous,
        word: previous.word + word.word,
        startTime: Math.min(previous.startTime, word.startTime),
        endTime: Math.max(previous.endTime, word.endTime),
        endsWithSpace: word.endsWithSpace,
        obscene: previous.obscene || word.obscene,
        ...(previous.romanWord || word.romanWord
          ? { romanWord: (previous.romanWord ?? "") + (word.romanWord ?? "") }
          : {}),
        ...(previous.ruby || word.ruby
          ? { ruby: [...(previous.ruby ?? []), ...(word.ruby ?? [])] }
          : {}),
      });
    } else {
      joined?.push(word);
    }
    if (text) previousTextIndex = i;
    offset += text.length;
  }

  return joined ?? words;
};

/**
 * 简化并标准化 Google Translate 罗马音结果。
 * 移除学术变音附加符号、规范化标点与空白，并将印度语系转写中的 ISO 拼写转换为易读的拉丁拼写。
 * @param reading - Google Translate 原始转写结果
 * @param sourceText - 对应的原文歌词行
 * @returns 适合阅读的大众化罗马音
 */
export const simplifyGoogleRomanization = (reading: string, sourceText = ""): string => {
  let value = String(reading || "");
  if (typeof value.normalize === "function") {
    value = value.normalize("NFKD");
  }

  value = value
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’‘`´]/g, "'")
    .replace(/[‐‑–—]/g, "-")
    .replace(/\s*'\s*/g, "'")
    .replace(/\s+/g, " ")
    .trim();

  if (/[\u0900-\u0d7f]/u.test(String(sourceText || ""))) {
    const originalLatinWords = new Set(
      (String(sourceText || "").match(/[A-Za-z]+/g) || []).map((word) => word.toLowerCase()),
    );
    if (originalLatinWords.size > 0) {
      value = value
        .split(/(\s+|[^\p{L}\p{N}]+)/u)
        .map((token) => {
          if (originalLatinWords.has(token.toLowerCase())) return token;
          return token.replace(/C(?!h)/g, "Ch").replace(/c(?!h)/g, "ch");
        })
        .join("");
    } else {
      value = value.replace(/C(?!h)/g, "Ch").replace(/c(?!h)/g, "ch");
    }
    if (/[’']\s*ਚ/u.test(String(sourceText || ""))) {
      value = value.replace(/'cha\b/gi, "'ch");
    }
  }

  return value;
};
