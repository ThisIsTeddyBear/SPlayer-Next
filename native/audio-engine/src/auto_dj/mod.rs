//! 双 deck 自动 DJ 混音引擎。

pub(crate) mod engine;
pub(crate) mod mixer;

pub(crate) use engine::{
    DeckLoadOptions, DjEngine, DjEvent, DjEventEmitter, MixPlan,
};
