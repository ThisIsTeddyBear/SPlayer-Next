use napi::bindgen_prelude::{Error, Result};
use napi_derive::napi;

use super::IntoNapiResult;
use crate::companion_video;

#[napi(object)]
pub struct JsCompanionVideoSegment {
    pub audio_start_ms: u32,
    pub audio_end_ms: u32,
    pub video_start_ms: u32,
}

/// 在后台匹配本地音轨与视频，避免影响正在播放的音频线程。
#[napi]
pub async fn match_companion_video(
    audio_path: String,
    video_path: String,
) -> Result<Vec<JsCompanionVideoSegment>> {
    let matches =
        tokio::task::spawn_blocking(move || companion_video::match_video(&audio_path, &video_path))
            .await
            .map_err(|error| Error::from_reason(format!("Companion video match failed: {error}")))?
            .into_napi()?;
    Ok(matches
        .into_iter()
        .map(|segment| JsCompanionVideoSegment {
            audio_start_ms: segment.audio_start_ms,
            audio_end_ms: segment.audio_end_ms,
            video_start_ms: segment.video_start_ms,
        })
        .collect())
}
