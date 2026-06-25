use crate::service::events::{TargetEventKey, tombstone::EventWithContentRow};
use polycentric_common::models::protos_v2::EventBundle;
use std::collections::HashMap;

#[derive(Default)]
pub struct HydrationState {
    pub deletes_by_target: HashMap<TargetEventKey, Vec<EventBundle>>,
    pub identity_events: Vec<EventWithContentRow>,
    pub profile_events: Vec<EventWithContentRow>,
    pub quote_post_events: Vec<EventWithContentRow>,
    pub repost_events: Vec<EventWithContentRow>,
    pub label_events: Vec<EventWithContentRow>,
}
