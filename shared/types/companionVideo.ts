export const COMPANION_VIDEO_SCHEME = "companion-video";

export interface CompanionVideoSegment {
  audioStartMs: number;
  audioEndMs: number;
  videoStartMs: number;
}

export interface CompanionVideo {
  url: string;
  segments: CompanionVideoSegment[];
}
