import type {
  CamelotKey,
  CamelotLetter,
  MusicalKey,
  MusicalMode,
} from "../types/autoDj";

const TONIC_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

const MAJOR_NUMBER_BY_TONIC = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];
const MINOR_NUMBER_BY_TONIC = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];

const TONIC_ALIASES: Record<string, number> = {
  c: 0,
  "c#": 1,
  db: 1,
  "c♯": 1,
  d: 2,
  "d#": 3,
  eb: 3,
  "d♯": 3,
  e: 4,
  fb: 4,
  f: 5,
  "f#": 6,
  gb: 6,
  "e#": 5,
  "f♯": 6,
  g: 7,
  "g#": 8,
  ab: 8,
  "g♯": 8,
  a: 9,
  "a#": 10,
  bb: 10,
  "b♭": 10,
  "a♯": 10,
  b: 11,
  cb: 11,
  "c♭": 11,
};

const MAJOR_MARKERS = ["major", "maj", "ionian", "m"];
const MINOR_MARKERS = ["minor", "min", "aeolian", "m"];

/** 规范化音高类到 0..11，非法输入返回 null */
export const normalizeTonic = (input: string): number | null => {
  const token = input
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/♯/g, "#")
    .replace(/♭/g, "b");
  if (!token) return null;
  const direct = TONIC_ALIASES[token];
  if (direct != null) return direct;
  return null;
};

/** 根据音高类和调式生成 Camelot 编码 */
export const camelotFromTonic = (tonic: number, mode: MusicalMode): CamelotKey => {
  const normalized = ((Math.round(tonic) % 12) + 12) % 12;
  const number =
    mode === "major" ? MAJOR_NUMBER_BY_TONIC[normalized] : MINOR_NUMBER_BY_TONIC[normalized];
  const letter: CamelotLetter = mode === "major" ? "B" : "A";
  return { number, letter, code: `${number}${letter}` };
};

export const musicalKeyFromTonic = (tonic: number, mode: MusicalMode): MusicalKey => {
  const normalized = ((Math.round(tonic) % 12) + 12) % 12;
  return {
    tonic: normalized,
    mode,
    name: `${TONIC_NAMES[normalized]} ${mode}`,
    camelot: camelotFromTonic(normalized, mode),
  };
};

/** 解析 Camelot 编码（如 8A），支持大小写与空白 */
export const parseCamelot = (input: string): CamelotKey | null => {
  const match = /^\s*(1[0-2]|[1-9])\s*([ab])\s*$/i.exec(input);
  if (!match) return null;
  const number = Number(match[1]);
  const letter = match[2].toUpperCase() as CamelotLetter;
  return { number, letter, code: `${number}${letter}` };
};

const parseMode = (raw: string): MusicalMode | null => {
  const token = raw.trim().toLowerCase();
  if (!token) return null;
  if (token === "m" || MINOR_MARKERS.slice(0, 3).includes(token) || token === "min") return "minor";
  if (MAJOR_MARKERS.slice(0, 3).includes(token)) return "major";
  return null;
};

/**
 * 解析常见调式字符串，支持 "C major"、"A minor"、"Am"、"F#m"、"Db"、"8A" 等
 * @param input - 调式名称或 Camelot 编码
 * @returns 规范化调式信息，无法解析时返回 null
 */
export const parseMusicalKey = (input: string): MusicalKey | null => {
  if (!input || typeof input !== "string") return null;
  const camelot = parseCamelot(input);
  if (camelot) return musicalKeyFromCamelot(camelot);

  const trimmed = input.trim();
  const match = /^([A-Ga-g][#♯b♭]?)\s*([A-Za-z]*)$/.exec(trimmed);
  if (!match) {
    const split = /^([A-Ga-g][#♯b♭]?)\s+(.+)$/.exec(trimmed);
    if (!split) return null;
    const tonic = normalizeTonic(split[1]);
    const mode = parseMode(split[2]);
    if (tonic === null || !mode) return null;
    return musicalKeyFromTonic(tonic, mode);
  }

  const tonic = normalizeTonic(match[1]);
  if (tonic === null) return null;
  const suffix = match[2].toLowerCase();
  if (!suffix) return musicalKeyFromTonic(tonic, "major");
  if (suffix === "m" || suffix === "min" || suffix === "minor") {
    return musicalKeyFromTonic(tonic, "minor");
  }
  if (suffix === "maj" || suffix === "major") {
    return musicalKeyFromTonic(tonic, "major");
  }
  return null;
};

const CAMELOT_TONIC_BY_LETTER: Record<CamelotLetter, number[]> = {
  // B 大调：1B=B, 2B=F#, 3B=Db, 4B=Ab, 5B=Eb, 6B=Bb, 7B=F, 8B=C, 9B=G, 10B=D, 11B=A, 12B=E
  B: [11, 6, 1, 8, 3, 10, 5, 0, 7, 2, 9, 4],
  // A 小调：1A=G#m, 2A=D#m, 3A=Bbm, 4A=Fm, 5A=Cm, 6A=Gm, 7A=Dm, 8A=Am, 9A=Em, 10A=Bm, 11A=F#m, 12A=C#m
  A: [8, 3, 10, 5, 0, 7, 2, 9, 4, 11, 6, 1],
};

/** 根据 Camelot 编码还原调式 */
export const musicalKeyFromCamelot = (key: CamelotKey): MusicalKey => {
  const number = ((Math.round(key.number) - 1 + 12) % 12) + 1;
  const tonic = CAMELOT_TONIC_BY_LETTER[key.letter][number - 1];
  return musicalKeyFromTonic(tonic, key.letter === "B" ? "major" : "minor");
};

/** 取同一 Camelot 环上向后偏移 n 个位置，支持 12↔1 环绕 */
export const wrapCamelotNumber = (number: number, offset: number): number => {
  return ((((number - 1 + offset) % 12) + 12) % 12) + 1;
};

/**
 * 计算 Camelot 和声兼容度，范围 0..1
 * 同调 1.0；相邻编号同字母 0.86；同编号 A/B 关系大小调 0.82；
 * 相邻编号且切换字母（能量提升）0.58；相隔两格 0.28；其余 0.08
 * @param from - 当前曲目调式
 * @param to - 候选曲目调式
 * @returns 兼容度分数
 */
export const camelotCompatibility = (from: CamelotKey, to: CamelotKey): number => {
  const sameLetter = from.letter === to.letter;
  if (from.number === to.number && sameLetter) return 1;
  if (from.number === to.number && !sameLetter) return 0.82;
  if (sameLetter) {
    const diff = Math.abs(from.number - to.number);
    const circular = Math.min(diff, 12 - diff);
    if (circular === 1) return 0.86;
    if (circular === 2) return 0.28;
    return 0.08;
  }
  const diff = Math.abs(from.number - to.number);
  const circular = Math.min(diff, 12 - diff);
  if (circular === 1) return 0.58;
  if (circular === 2) return 0.18;
  return 0.05;
};

/** 返回与给定调式最兼容的 Camelot 目标（按推荐优先级排序） */
export const recommendedCamelotKeys = (from: CamelotKey): CamelotKey[] => {
  const targets: CamelotKey[] = [
    from,
    {
      number: wrapCamelotNumber(from.number, -1),
      letter: from.letter,
      code: `${wrapCamelotNumber(from.number, -1)}${from.letter}`,
    },
    {
      number: wrapCamelotNumber(from.number, 1),
      letter: from.letter,
      code: `${wrapCamelotNumber(from.number, 1)}${from.letter}`,
    },
    {
      number: from.number,
      letter: from.letter === "A" ? "B" : "A",
      code: `${from.number}${from.letter === "A" ? "B" : "A"}`,
    },
    {
      number: wrapCamelotNumber(from.number, -1),
      letter: from.letter === "A" ? "B" : "A",
      code: `${wrapCamelotNumber(from.number, -1)}${from.letter === "A" ? "B" : "A"}`,
    },
    {
      number: wrapCamelotNumber(from.number, 1),
      letter: from.letter === "A" ? "B" : "A",
      code: `${wrapCamelotNumber(from.number, 1)}${from.letter === "A" ? "B" : "A"}`,
    },
  ];
  return targets;
};
