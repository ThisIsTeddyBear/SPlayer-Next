use std::collections::VecDeque;

use crate::model::{MetadataPayload, PlayModeParam, PlayStateParam, TimelineParam};

pub(super) enum Update {
    Metadata(MetadataPayload),
    PlaybackStatus(PlayStateParam),
    Rate(f64),
    Timeline(TimelineParam),
    PlayMode(PlayModeParam),
}

pub(super) struct CoverRequest {
    pub generation: u64,
    pub cover_generation: u64,
    pub data: Vec<u8>,
}

#[derive(Default)]
pub(super) struct UpdateQueue {
    generation: u64,
    enabled: bool,
    updates: VecDeque<Update>,
    worker_running: bool,
    pending_cover: Option<CoverRequest>,
    cover_worker_running: bool,
}

impl UpdateQueue {
    pub fn reset(&mut self, enabled: bool) -> u64 {
        self.generation = self.generation.wrapping_add(1);
        self.enabled = enabled;
        self.updates.clear();
        self.pending_cover = None;
        self.generation
    }

    pub fn push(&mut self, update: Update) -> bool {
        if !self.enabled {
            return false;
        }
        // 仅合并相邻进度，歌曲切换和播放状态仍按提交顺序处理。
        if let (Some(Update::Timeline(previous)), Update::Timeline(next)) =
            (self.updates.back_mut(), &update)
        {
            *previous = *next;
        } else {
            self.updates.push_back(update);
        }

        if self.worker_running {
            return false;
        }
        self.worker_running = true;
        true
    }

    pub fn pop(&mut self) -> Option<(u64, Update)> {
        if let Some(update) = self.updates.pop_front() {
            Some((self.generation, update))
        } else {
            self.worker_running = false;
            None
        }
    }

    pub fn request_cover(&mut self, request: Option<CoverRequest>) -> bool {
        self.pending_cover = request;
        if self.pending_cover.is_none() || self.cover_worker_running {
            return false;
        }
        self.cover_worker_running = true;
        true
    }

    pub fn pop_cover(&mut self) -> Option<CoverRequest> {
        if let Some(request) = self.pending_cover.take() {
            Some(request)
        } else {
            self.cover_worker_running = false;
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::PlaybackStatus;
    use std::sync::{Arc, Barrier, Mutex};
    use std::thread;

    fn timeline(current_ms: f64) -> Update {
        Update::Timeline(TimelineParam {
            current_ms,
            total_ms: 1_000.0,
            seeked: None,
        })
    }

    #[test]
    fn adjacent_timelines_coalesce_without_crossing_state_changes() {
        let mut queue = UpdateQueue::default();
        let generation = queue.reset(true);
        assert!(queue.push(timeline(10.0)));
        assert!(!queue.push(timeline(20.0)));
        assert!(!queue.push(Update::PlaybackStatus(PlayStateParam {
            status: PlaybackStatus::Paused,
        })));
        assert!(!queue.push(timeline(30.0)));
        assert!(!queue.push(timeline(40.0)));

        assert!(
            matches!(queue.pop(), Some((g, Update::Timeline(t))) if g == generation && t.current_ms == 20.0)
        );
        assert!(
            matches!(queue.pop(), Some((_, Update::PlaybackStatus(p))) if p.status == PlaybackStatus::Paused)
        );
        assert!(matches!(queue.pop(), Some((_, Update::Timeline(t))) if t.current_ms == 40.0));
        assert!(queue.pop().is_none());
        assert!(queue.push(timeline(50.0)));
    }

    #[test]
    fn concurrent_producers_schedule_one_worker_and_bound_pending_timeline() {
        let queue = Arc::new(Mutex::new(UpdateQueue::default()));
        queue.lock().unwrap().reset(true);
        let barrier = Arc::new(Barrier::new(4));
        let mut producers = Vec::new();
        for producer in 0..4 {
            let queue = Arc::clone(&queue);
            let barrier = Arc::clone(&barrier);
            producers.push(thread::spawn(move || {
                barrier.wait();
                (0..100)
                    .filter(|index| {
                        queue
                            .lock()
                            .unwrap()
                            .push(timeline(f64::from(producer * 100 + index)))
                    })
                    .count()
            }));
        }
        let scheduled: usize = producers.into_iter().map(|p| p.join().unwrap()).sum();

        assert_eq!(scheduled, 1);
        assert_eq!(queue.lock().unwrap().updates.len(), 1);
    }

    #[test]
    fn reset_discards_old_updates_and_cover_requests() {
        let mut queue = UpdateQueue::default();
        let old = queue.reset(true);
        assert!(queue.push(timeline(10.0)));
        assert!(queue.request_cover(Some(CoverRequest {
            generation: old,
            cover_generation: 1,
            data: vec![1],
        })));
        assert!(!queue.request_cover(Some(CoverRequest {
            generation: old,
            cover_generation: 2,
            data: vec![2],
        })));
        assert_eq!(queue.pop_cover().unwrap().data, vec![2]);
        assert!(!queue.request_cover(Some(CoverRequest {
            generation: old,
            cover_generation: 3,
            data: vec![3],
        })));

        let disabled = queue.reset(false);
        assert_ne!(disabled, old);
        assert!(!queue.push(timeline(20.0)));
        assert!(queue.pop().is_none());
        assert!(queue.pop_cover().is_none());

        let current = queue.reset(true);
        assert!(queue.push(timeline(30.0)));
        assert!(
            matches!(queue.pop(), Some((g, Update::Timeline(t))) if g == current && t.current_ms == 30.0)
        );
    }
}
