pub mod dedup;
pub mod key;

use std::collections::HashMap;
use std::sync::Arc;
use std::{cmp, mem};

use polycentric_common::models::protos_v2::{self, EventMetadata};
use polycentric_common::models::protos_v2::{
    EventBundle, EventHint, ListEventsFilters, ListEventsRequest, ListEventsResponse,
    event_sync_service_client::EventSyncServiceClient,
};
use prost::Message;

use crate::query::event::dedup::{EventDedupKey, event_dedup_key};
use crate::query::event::key::{EventKey, PublicKey};
use crate::query::validation::{retain_validated_bundles, retain_validated_hints};
use crate::query::{
    QueryClient, QueryKey, QueryObservable, QueryOpts, QueryResult, QueryStatus, channel,
};
use crate::rx::observable::Observable;

#[derive(Clone, Debug, uniffi::Record)]
pub struct ListEventsArgs {
    pub size: Option<i32>,
    pub identity: Option<String>,
    pub collection: Option<i32>,
    pub signed_by: Option<PublicKey>,
    pub sequence_gt: Option<i64>,
    pub sequence_lt: Option<i64>,
    pub heads: Option<Vec<EventKey>>,
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct GetEventArgs {
    pub identity: String,
    pub collection: i32,
    pub sequence: u64,
}

fn merge_bundle_meta(left: EventMetadata, right: EventMetadata) -> EventMetadata {
    let reply_count = match (left.reply_count, right.reply_count) {
        (Some(left), Some(right)) => Some(cmp::max(left, right)),
        (Some(left), None) => Some(left),
        (None, Some(right)) => Some(right),
        (None, None) => None,
    };

    EventMetadata { reply_count }
}

/// Assume the event keys are the same and merge data.
pub fn merge_bundle(left: EventBundle, right: EventBundle) -> EventBundle {
    let signed_event = left.signed_event.or(right.signed_event);
    let serialized_content = left.serialized_content.or(right.serialized_content);

    // TODO: smarter event proof merge
    let event_proofs = if !left.event_proofs.is_empty() {
        left.event_proofs
    } else {
        right.event_proofs
    };

    let meta = match (left.meta, right.meta) {
        (Some(left), Some(right)) => Some(merge_bundle_meta(left, right)),
        (Some(left), None) => Some(left),
        (None, Some(right)) => Some(right),
        (None, None) => None,
    };

    EventBundle {
        signed_event,
        serialized_content,
        event_proofs,
        meta,
    }
}

/// Deduplicate `bundles`, merging all bundles that have the same event key.
/// This function does *not* validate the bundles.
pub fn merge_event_bundles(bundles: Vec<EventBundle>) -> Vec<EventBundle> {
    let mut merged: Vec<EventBundle> = Vec::new();

    // Maps an event key to an index in `merged`.
    // We use a vec + hashmap to maintain item ordering.
    let mut index: HashMap<EventDedupKey, usize> = HashMap::new();

    for bundle in bundles {
        match event_dedup_key(&bundle) {
            Some(k) => match index.get(&k) {
                Some(&i) => {
                    let existing = mem::take(&mut merged[i]);
                    merged[i] = merge_bundle(existing, bundle);
                }
                None => {
                    index.insert(k, merged.len());
                    merged.push(bundle);
                }
            },
            None => merged.push(bundle),
        }
    }

    merged
}

/// Deduplicate `hints`, merging all hints that have the same event key.
/// Hints without a bundle are dropped.
/// This function does *not* validate the bundles.
pub fn merge_event_hints(hints: Vec<EventHint>) -> Vec<EventHint> {
    let hint_bundles = hints.into_iter().filter_map(|h| h.event_bundle).collect();
    let bundles = merge_event_bundles(hint_bundles);

    bundles
        .into_iter()
        .map(|b| EventHint {
            event_bundle: Some(b),
        })
        .collect()
}

fn merge_list_events_responses(
    values: &[Vec<u8>],
    client: &std::sync::Arc<std::sync::Mutex<crate::client::PolycentricClient>>,
) -> Vec<u8> {
    let mut merged = ListEventsResponse::default();
    for v in values {
        if let Ok(incoming) = ListEventsResponse::decode(v.as_slice()) {
            merged.event_bundles.extend(incoming.event_bundles);
            merged.event_hints.extend(incoming.event_hints);
        }
    }

    merged.event_bundles = merge_event_bundles(merged.event_bundles);
    merged.event_hints = merge_event_hints(merged.event_hints);

    {
        let c = client.lock().unwrap();
        retain_validated_bundles(&c, &mut merged.event_bundles);
        retain_validated_hints(&c, &mut merged.event_hints);
    }

    merged.encode_to_vec()
}

/// Returns serialized `ListEventsResponse` proto bytes on each emission with
/// `event_bundles` deduped by `EventKey`.
pub fn list_events(
    query_client: &QueryClient<Vec<u8>>,
    query_key: Option<QueryKey>,
    args: ListEventsArgs,
    opts: Option<QueryOpts>,
) -> Arc<dyn QueryObservable> {
    let ListEventsArgs {
        size,
        identity,
        collection,
        signed_by,
        sequence_gt,
        sequence_lt,
        heads,
    } = args;

    let heads = heads
        .unwrap_or_default()
        .into_iter()
        .map(
            |EventKey {
                 collection,
                 identity,
                 signed_by,
                 sequence,
             }| {
                let PublicKey { key_type, key } = signed_by;
                protos_v2::EventKey {
                    collection,
                    identity,
                    signed_by: Some(protos_v2::PublicKey { key_type, key }),
                    sequence,
                }
            },
        )
        .collect();

    let request = ListEventsRequest {
        filters: Some(ListEventsFilters {
            collection,
            identity,
            signed_by: signed_by.map(Into::into),
            sequence_gt,
            sequence_lt,
            heads,
        }),
        size,
    };

    let client = query_client.client().clone();
    let query_fn = move |server_url: String| {
        let request = request.clone();
        let client = client.clone();
        async move {
            let response = EventSyncServiceClient::new(channel(&server_url)?)
                .list_events(request)
                .await
                .map_err(|e| format!("list_events [{server_url}]: {e}"))?
                .into_inner();
            let bytes = response.encode_to_vec();
            let hint_bundles: Vec<_> = response
                .event_hints
                .into_iter()
                .filter_map(|h| h.event_bundle)
                .collect();
            {
                let mut c = client.lock().unwrap();
                c.copy_bundles(hint_bundles);
                c.copy_bundles(response.event_bundles);
            }
            Ok(bytes)
        }
    };

    Arc::new(query_client.fetch(query_key, query_fn, merge_list_events_responses, opts))
}

/// Merge function for `get_event`. Each per-server slot stores the
/// bytes of a single `EventBundle` (or empty when that server had
/// nothing). Picks the first non-empty value whose bundle validates;
/// returns empty bytes if none do.
fn merge_event(
    values: &[Vec<u8>],
    client: &std::sync::Arc<std::sync::Mutex<crate::client::PolycentricClient>>,
) -> Vec<u8> {
    let c = client.lock().unwrap();
    let mut first_error: Option<String> = None;
    for v in values {
        if v.is_empty() {
            continue;
        }
        let Ok(bundle) = EventBundle::decode(v.as_slice()) else {
            continue;
        };
        let Some(signed) = bundle.signed_event.as_ref() else {
            continue;
        };
        match c.validate_event(signed, &bundle.event_proofs) {
            Ok(()) => return v.clone(),
            Err(e) => {
                first_error.get_or_insert_with(|| format!("{e:?}"));
            }
        }
    }
    if let Some(reason) = first_error {
        crate::logging::log_debug(|| {
            format!("[merge_event] no valid bundle; first reason: {reason}")
        });
    }
    Vec::new()
}

/// Return a single event based on its key (or partial key)
pub fn get_event(
    query_client: &QueryClient<Vec<u8>>,
    query_key: Option<QueryKey>,
    args: GetEventArgs,
    opts: Option<QueryOpts>,
) -> Arc<dyn QueryObservable> {
    let GetEventArgs {
        identity,
        collection,
        sequence,
    } = args;

    if let Some(bundle) = query_client
        .client()
        .lock()
        .unwrap()
        .find_event_bundle_by_sequence(&identity, collection, sequence)
    {
        let bytes = bundle.encode_to_vec();
        let observable: Observable<QueryResult<Vec<u8>>> = Observable::new(move |subscriber| {
            subscriber.next(QueryResult {
                data: Some(bytes.clone()),
                status: QueryStatus::Success,
                successful_servers: 0,
                pending_servers: 0,
            });
            subscriber.complete();
        });
        return Arc::new(observable);
    }

    let sequence_i64 = sequence as i64;
    let request = ListEventsRequest {
        filters: Some(ListEventsFilters {
            collection: Some(collection),
            identity: Some(identity),
            signed_by: None,
            sequence_gt: Some(sequence_i64.saturating_sub(1)),
            sequence_lt: Some(sequence_i64.saturating_add(1)),
            heads: vec![],
        }),
        size: Some(1),
    };

    let client = query_client.client().clone();

    let query_fn = move |server_url: String| {
        let request = request.clone();
        let client = client.clone();
        async move {
            let response = EventSyncServiceClient::new(channel(&server_url)?)
                .list_events(request)
                .await
                .map_err(|e| format!("get_event [{server_url}]: {e}"))?
                .into_inner();
            let bytes = response
                .event_bundles
                .first()
                .map(EventBundle::encode_to_vec)
                .unwrap_or_default();
            let hint_bundles: Vec<_> = response
                .event_hints
                .into_iter()
                .filter_map(|h| h.event_bundle)
                .collect();
            {
                let mut c = client.lock().unwrap();
                c.copy_bundles(hint_bundles);
                c.copy_bundles(response.event_bundles);
            }
            Ok(bytes)
        }
    };

    Arc::new(query_client.fetch(query_key, query_fn, merge_event, opts))
}
