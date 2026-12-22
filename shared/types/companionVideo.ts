export const COMPANION_VIDEO_SCHEME = "companion-video";
export const COMPANION_VIDEO_MIN_SEGMENT_MS = 4_000;

export interface CompanionVideoSegment {
  audioStartMs: number;
  audioEndMs: number;
  videoStartMs: number;
}

export interface CompanionVideoContinuation extends CompanionVideoSegment {
  /** 零表示保持当前画面。 */
  videoRate: number;
}

/** 裁边量以源视频高度为单位，零表示保留完整画面。 */
export interface CompanionVideoFraming {
  top: number;
  bottom: number;
}

export interface CompanionVideo {
  url: string;
  segments: CompanionVideoSegment[];
  framing?: CompanionVideoFraming;
}
