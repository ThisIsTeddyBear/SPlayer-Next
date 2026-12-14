export const COMPANION_VIDEO_SCHEME = "companion-video";
export const COMPANION_VIDEO_MIN_SEGMENT_MS = 4_000;

export interface CompanionVideoSegment {
  audioStartMs: number;
  audioEndMs: number;
  videoStartMs: number;
}

export interface CompanionVideoContinuation extends CompanionVideoSegment {
  videoRate: number;
}

export interface CompanionVideo {
  url: string;
  segments: CompanionVideoSegment[];
}
