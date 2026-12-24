use std::sync::{Arc, LazyLock, Mutex};

use anyhow::Result;
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use tokio::runtime::Runtime;
use windows::{
    Foundation::{TimeSpan, TypedEventHandler},
    Media::{
        MediaPlaybackAutoRepeatMode, MediaPlaybackStatus, MediaPlaybackType, Playback::MediaPlayer,
        PlaybackPositionChangeRequestedEventArgs, PlaybackRateChangeRequestedEventArgs,
        SystemMediaTransportControls, SystemMediaTransportControlsButton,
        SystemMediaTransportControlsButtonPressedEventArgs,
        SystemMediaTransportControlsTimelineProperties,
    },
    Storage::Streams::{DataWriter, InMemoryRandomAccessStream, RandomAccessStreamReference},
    core::{HSTRING, Ref},
};

use super::{MediaThreadsafeFunction, SystemMediaControls};
use crate::model::{
    MediaEvent, MediaEventType, MetadataPayload, PlayModeParam, PlayStateParam,
    PlaybackStatus as AppPlaybackStatus, RepeatMode, TimelineParam,
};

mod queue;
use queue::{CoverRequest, Update, UpdateQueue};

const HNS_PER_MS: f64 = 10_000.0;

static TOKIO_RT: LazyLock<Runtime> = LazyLock::new(|| {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        // WinRT 调用要求线程已加入 COM apartment。不显式初始化时只是隐式蹭进程 MTA
        //（Electron 进程恰好有），这里显式保证 MTA 存在，worker 线程合法加入
        .on_thread_start(|| unsafe {
            let _ = windows::Win32::System::Com::CoIncrementMTAUsage();
        })
        .build()
        .expect("创建 Tokio 运行时失败")
});

struct SmtcTokens {
    button_pressed: i64,
    shuffle_changed: i64,
    repeat_changed: i64,
    seek_requested: i64,
    rate_changed: i64,
}

struct SmtcContext {
    player: MediaPlayer,
    tokens: SmtcTokens,
    callback: Option<Arc<MediaThreadsafeFunction>>,
    /// 封面更新代数，每次 update_metadata 递增，旧任务发现代数过期后自行放弃
    cover_generation: u64,
    update_generation: u64,
    is_enabled: bool,
    has_metadata: bool,
}

impl SmtcContext {
    fn smtc(&self) -> Result<SystemMediaTransportControls> {
        Ok(self.player.SystemMediaTransportControls()?)
    }

    fn remove_handlers(&self) -> Result<()> {
        let smtc = self.smtc()?;
        smtc.RemoveButtonPressed(self.tokens.button_pressed)?;
        smtc.RemoveShuffleEnabledChangeRequested(self.tokens.shuffle_changed)?;
        smtc.RemoveAutoRepeatModeChangeRequested(self.tokens.repeat_changed)?;
        smtc.RemovePlaybackPositionChangeRequested(self.tokens.seek_requested)?;
        smtc.RemovePlaybackRateChangeRequested(self.tokens.rate_changed)?;
        Ok(())
    }
}

impl Drop for SmtcContext {
    fn drop(&mut self) {
        let _ = self.remove_handlers();
        if let Ok(smtc) = self.smtc() {
            let _ = smtc.SetIsEnabled(false);
        }
    }
}

static CTX: LazyLock<Mutex<Option<SmtcContext>>> = LazyLock::new(|| Mutex::new(None));
static UPDATES: LazyLock<Mutex<UpdateQueue>> = LazyLock::new(|| Mutex::new(UpdateQueue::default()));

fn dispatch(event: MediaEvent) {
    let cb: Option<Arc<MediaThreadsafeFunction>> = CTX
        .lock()
        .ok()
        .and_then(|g| g.as_ref().and_then(|ctx| ctx.callback.clone()));

    if let Some(tsfn) = cb {
        tsfn.call(event, ThreadsafeFunctionCallMode::NonBlocking);
    }
}

fn with_ctx<F>(f: F) -> Result<()>
where
    F: FnOnce(&mut SmtcContext) -> Result<()>,
{
    let mut guard = CTX
        .lock()
        .map_err(|e| anyhow::anyhow!("SMTC lock failed: {e}"))?;
    if let Some(ctx) = guard.as_mut() {
        f(ctx)
    } else {
        Ok(())
    }
}

async fn make_cover_stream(bytes: Vec<u8>) -> Option<RandomAccessStreamReference> {
    let r: windows::core::Result<RandomAccessStreamReference> = (async {
        let stream = InMemoryRandomAccessStream::new()?;
        let writer = DataWriter::CreateDataWriter(&stream)?;
        writer.WriteBytes(&bytes)?;
        writer.StoreAsync()?.await?;
        writer.DetachStream()?;
        stream.Seek(0)?;
        RandomAccessStreamReference::CreateFromStream(&stream)
    })
    .await;
    r.ok()
}

fn update_display(
    ctx: &SmtcContext,
    title: &str,
    artist: &str,
    album: &str,
    thumb: Option<&RandomAccessStreamReference>,
) -> Result<()> {
    let smtc = ctx.smtc()?;
    let updater = smtc.DisplayUpdater()?;
    updater.SetType(MediaPlaybackType::Music)?;
    let props = updater.MusicProperties()?;
    props.SetTitle(&HSTRING::from(title))?;
    props.SetArtist(&HSTRING::from(artist))?;
    props.SetAlbumTitle(&HSTRING::from(album))?;
    updater.SetThumbnail(thumb)?;
    updater.Update()?;
    Ok(())
}

fn reset_update_queue(enabled: bool) -> u64 {
    UPDATES
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .reset(enabled)
}

fn enqueue_update(update: Update) {
    let start_worker = UPDATES
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .push(update);
    if start_worker {
        TOKIO_RT.spawn(async {
            loop {
                let next = UPDATES
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .pop();
                let Some((generation, update)) = next else {
                    break;
                };
                let _ = with_ctx(|ctx| {
                    if ctx.is_enabled && ctx.update_generation == generation {
                        apply_update(ctx, update)?;
                    }
                    Ok(())
                });
            }
        });
    }
}

fn apply_update(ctx: &mut SmtcContext, update: Update) -> Result<()> {
    match update {
        Update::Metadata(payload) => {
            ctx.cover_generation = ctx.cover_generation.wrapping_add(1);
            update_display(
                ctx,
                &payload.title,
                &payload.artist_text(),
                &payload.album,
                None,
            )?;
            ctx.has_metadata = true;
            let request = payload.cover_data.map(|data| CoverRequest {
                generation: ctx.update_generation,
                cover_generation: ctx.cover_generation,
                data,
            });
            queue_cover(request);
        }
        Update::PlaybackStatus(payload) => {
            let status = match payload.status {
                AppPlaybackStatus::Playing => MediaPlaybackStatus::Playing,
                AppPlaybackStatus::Paused => MediaPlaybackStatus::Paused,
            };
            ctx.smtc()?.SetPlaybackStatus(status)?;
        }
        Update::Rate(rate) => ctx.smtc()?.SetPlaybackRate(rate)?,
        Update::Timeline(payload) => {
            let props = SystemMediaTransportControlsTimelineProperties::new()?;
            props.SetStartTime(TimeSpan { Duration: 0 })?;
            props.SetPosition(TimeSpan {
                Duration: (payload.current_ms * HNS_PER_MS) as i64,
            })?;
            props.SetEndTime(TimeSpan {
                Duration: (payload.total_ms * HNS_PER_MS) as i64,
            })?;
            ctx.smtc()?.UpdateTimelineProperties(&props)?;
        }
        Update::PlayMode(payload) => {
            let smtc = ctx.smtc()?;
            smtc.SetShuffleEnabled(payload.shuffle)?;
            let mode = match payload.repeat {
                RepeatMode::Track => MediaPlaybackAutoRepeatMode::Track,
                RepeatMode::List => MediaPlaybackAutoRepeatMode::List,
                RepeatMode::None => MediaPlaybackAutoRepeatMode::None,
            };
            smtc.SetAutoRepeatMode(mode)?;
        }
    }
    Ok(())
}

fn queue_cover(request: Option<CoverRequest>) {
    let start_worker = UPDATES
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .request_cover(request);
    if start_worker {
        TOKIO_RT.spawn(async {
            loop {
                let next = UPDATES
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .pop_cover();
                let Some(request) = next else { break };
                // WinRT 封面流正常完成后才释放，旧任务的结果由代数检查丢弃。
                let thumb = make_cover_stream(request.data).await;
                let _ = with_ctx(|ctx| {
                    if ctx.is_enabled
                        && ctx.update_generation == request.generation
                        && ctx.cover_generation == request.cover_generation
                    {
                        let updater = ctx.smtc()?.DisplayUpdater()?;
                        updater.SetThumbnail(thumb.as_ref())?;
                        updater.Update()?;
                    }
                    Ok(())
                });
            }
        });
    }
}

pub struct WindowsImpl;

impl WindowsImpl {
    pub const fn new() -> Self {
        Self
    }
}

impl SystemMediaControls for WindowsImpl {
    fn initialize(&self) -> Result<()> {
        let player = MediaPlayer::new()?;
        let smtc = player.SystemMediaTransportControls()?;

        smtc.SetIsEnabled(false)?;
        smtc.SetIsPlayEnabled(true)?;
        smtc.SetIsPauseEnabled(true)?;
        smtc.SetIsStopEnabled(true)?;
        smtc.SetIsNextEnabled(true)?;
        smtc.SetIsPreviousEnabled(true)?;

        let btn_handler = TypedEventHandler::new(
            move |_: Ref<SystemMediaTransportControls>,
                  args: Ref<SystemMediaTransportControlsButtonPressedEventArgs>| {
                if let Some(args) = args.as_ref() {
                    let evt = match args.Button()? {
                        SystemMediaTransportControlsButton::Play => {
                            Some(MediaEvent::new(MediaEventType::Play))
                        }
                        SystemMediaTransportControlsButton::Pause => {
                            Some(MediaEvent::new(MediaEventType::Pause))
                        }
                        SystemMediaTransportControlsButton::Stop => {
                            Some(MediaEvent::new(MediaEventType::Stop))
                        }
                        SystemMediaTransportControlsButton::Next => {
                            Some(MediaEvent::new(MediaEventType::NextTrack))
                        }
                        SystemMediaTransportControlsButton::Previous => {
                            Some(MediaEvent::new(MediaEventType::PrevTrack))
                        }
                        _ => None,
                    };
                    if let Some(e) = evt {
                        dispatch(e);
                    }
                }
                Ok(())
            },
        );
        let button_pressed = smtc.ButtonPressed(&btn_handler)?;

        let shuffle_changed =
            smtc.ShuffleEnabledChangeRequested(&TypedEventHandler::new(move |_, _| {
                dispatch(MediaEvent::new(MediaEventType::ToggleShuffle));
                Ok(())
            }))?;

        let repeat_changed =
            smtc.AutoRepeatModeChangeRequested(&TypedEventHandler::new(move |_, _| {
                dispatch(MediaEvent::new(MediaEventType::ToggleRepeat));
                Ok(())
            }))?;

        let seek_requested = smtc.PlaybackPositionChangeRequested(&TypedEventHandler::new(
            move |_, args: Ref<PlaybackPositionChangeRequestedEventArgs>| {
                if let Some(args) = args.as_ref() {
                    let pos_ms = (args.RequestedPlaybackPosition()?.Duration as f64) / HNS_PER_MS;
                    dispatch(MediaEvent::seek(pos_ms));
                }
                Ok(())
            },
        ))?;

        let rate_changed = smtc.PlaybackRateChangeRequested(&TypedEventHandler::new(
            move |_, args: Ref<PlaybackRateChangeRequestedEventArgs>| {
                if let Some(args) = args.as_ref() {
                    dispatch(MediaEvent::set_rate(args.RequestedPlaybackRate()?));
                }
                Ok(())
            },
        ))?;

        let mut context = SmtcContext {
            player,
            tokens: SmtcTokens {
                button_pressed,
                shuffle_changed,
                repeat_changed,
                seek_requested,
                rate_changed,
            },
            callback: None,
            cover_generation: 0,
            update_generation: 0,
            is_enabled: false,
            has_metadata: false,
        };

        if let Ok(mut g) = CTX.lock() {
            context.update_generation = reset_update_queue(false);
            let previous = g.replace(context);
            drop(g);
            drop(previous);
        }
        Ok(())
    }

    fn enable(&self) -> Result<()> {
        with_ctx(|ctx| {
            ctx.smtc()?.SetIsEnabled(true)?;
            if !ctx.is_enabled {
                ctx.is_enabled = true;
                ctx.update_generation = reset_update_queue(true);
            }
            if !ctx.has_metadata {
                update_display(ctx, "SPlayer Next", "", "", None)?;
                ctx.has_metadata = true;
            }
            Ok(())
        })
    }

    fn disable(&self) -> Result<()> {
        with_ctx(|ctx| {
            ctx.is_enabled = false;
            ctx.update_generation = reset_update_queue(false);
            Ok(ctx.smtc()?.SetIsEnabled(false)?)
        })
    }

    fn shutdown(&self) -> Result<()> {
        if let Ok(mut g) = CTX.lock() {
            reset_update_queue(false);
            let previous = g.take();
            drop(g);
            drop(previous);
        }
        Ok(())
    }

    fn register_event_handler(&self, callback: MediaThreadsafeFunction) -> Result<()> {
        if let Ok(mut g) = CTX.lock() {
            if let Some(ctx) = g.as_mut() {
                ctx.callback = Some(Arc::new(callback));
            }
        }
        Ok(())
    }

    fn update_metadata(&self, payload: MetadataPayload) {
        enqueue_update(Update::Metadata(payload));
    }

    fn update_playback_status(&self, payload: PlayStateParam) {
        enqueue_update(Update::PlaybackStatus(payload));
    }

    fn update_playback_rate(&self, rate: f64) {
        enqueue_update(Update::Rate(rate));
    }

    fn update_volume(&self, _volume: f64) {}

    fn update_timeline(&self, payload: TimelineParam) {
        enqueue_update(Update::Timeline(payload));
    }

    fn update_play_mode(&self, payload: PlayModeParam) {
        enqueue_update(Update::PlayMode(payload));
    }
}
