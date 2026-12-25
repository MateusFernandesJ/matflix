use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::Response;
use bytes::Bytes;
use futures::StreamExt;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, Notify, Semaphore};

use crate::config::R2CacheConfig;
use crate::db::{Db, R2ClipRecord, R2SegmentRecord, R2StreamRecord};
use crate::error::AppError;
use crate::providers::ExtStore;
use crate::range::{parse_range, RangeParse};
use crate::selection::{load_selection_file, now_secs, refresh_selection};
use crate::telegram::Telegram;

const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const MAX_EXPLICIT_FILL_SEGMENTS: usize = 8;
pub const DEFAULT_CLIP_DURATION_SECS: f64 = 12.0;
const MIN_CLIP_DURATION_SECS: f64 = 10.0;
const MAX_CLIP_DURATION_SECS: f64 = 15.0;
const MIN_CLIP_BYTES: u64 = 65_536;
const MAX_CLIP_BYTES: u64 = 67_108_864;

/// Normalized user namespace for multi-user cache isolation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UserScope {
    pub hash: String,
    pub is_default: bool,
}

impl UserScope {
    /// Normalizes a user identifier and derives a non-reversible 16-hex-char hash.
    /// Raw user identifiers are never written into R2 object keys or logs.
    pub fn from_raw(raw: Option<&str>) -> Self {
        let cleaned = raw
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .map(|s| s.to_ascii_lowercase());
        let is_default = cleaned.is_none();
        let canonical = cleaned.as_deref().unwrap_or("default");
        let digest = sha256_hex(format!("fenix_user:{canonical}").as_bytes());
        Self {
            hash: digest[..16].to_string(),
            is_default,
        }
    }

    /// Extracts the authenticated user exclusively from the trusted `X-Fenix-User` header
    /// set by the Cloudflare Worker. Query parameters (`?user=`) are never trusted.
    pub fn from_headers(headers: &HeaderMap) -> Self {
        let from_header = headers
            .get("x-fenix-user")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        Self::from_raw(from_header)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MediaKind {
    Movie,
    Series,
    AnimeMovie,
    AnimeSeries,
}

impl MediaKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Movie => "movie",
            Self::Series => "series",
            Self::AnimeMovie => "anime_movie",
            Self::AnimeSeries => "anime_series",
        }
    }
}

#[derive(Clone, Debug)]
pub enum StreamSource {
    Telegram { selection_token: String },
    External { ext_token: String },
}

#[derive(Clone, Debug)]
pub struct CacheIdentity {
    pub user: UserScope,
    pub media_kind: MediaKind,
    pub media_id: i64,
    pub season: i32,
    pub episode: i32,
    pub stream_id: String,
}

impl CacheIdentity {
    pub fn stream_hash(&self) -> String {
        sha256_hex(self.stream_id.as_bytes())[..24].to_string()
    }

    pub fn cache_key(&self) -> String {
        let stream_hash = self.stream_hash();
        sha256_hex(
            format!(
                "{}|{}|{}|{}|{}|{}",
                self.user.hash,
                self.media_kind.as_str(),
                self.media_id,
                self.season,
                self.episode,
                stream_hash
            )
            .as_bytes(),
        )
    }

    pub fn object_key(&self, prefix: &str, segment_index: u64) -> String {
        object_key_from_parts(
            prefix,
            &self.user.hash,
            self.media_kind.as_str(),
            self.media_id,
            self.season,
            self.episode,
            &self.stream_hash(),
            segment_index,
        )
    }
}

#[allow(clippy::too_many_arguments)]
pub fn object_key_from_parts(
    prefix: &str,
    user_hash: &str,
    media_kind: &str,
    media_id: i64,
    season: i32,
    episode: i32,
    stream_hash: &str,
    segment_index: u64,
) -> String {
    let clean_prefix = prefix.trim_matches('/');
    let base = if clean_prefix.is_empty() {
        "v1"
    } else {
        clean_prefix
    };
    format!(
        "{base}/u/{user_hash}/m/{media_kind}/{media_id}/e/{season}/{episode}/s/{stream_hash}/seg_{segment_index:06}.bin"
    )
}

pub fn clip_object_key(
    prefix: &str,
    rec: &R2StreamRecord,
    clip_id: &str,
    segment_index: u64,
) -> String {
    let clean_prefix = prefix.trim_matches('/');
    let base = if clean_prefix.is_empty() {
        "v1"
    } else {
        clean_prefix
    };
    let stream_hash = sha256_hex(rec.stream_id.as_bytes());
    format!(
        "{base}/u/{}/m/{}/{}/e/{}/{}/s/{}/c/{clip_id}/seg_{segment_index:06}.bin",
        rec.user_hash, rec.media_kind, rec.media_id, rec.season, rec.episode, &stream_hash[..24]
    )
}

pub fn stream_object_key(prefix: &str, rec: &R2StreamRecord, segment_index: u64) -> String {
    let stream_hash = sha256_hex(rec.stream_id.as_bytes());
    object_key_from_parts(
        prefix,
        &rec.user_hash,
        &rec.media_kind,
        rec.media_id,
        rec.season,
        rec.episode,
        &stream_hash[..24],
        segment_index,
    )
}

pub fn new_opaque_token() -> String {
    let bytes: [u8; 24] = rand::random();
    hex::encode(bytes)
}

pub fn is_valid_opaque_token(token: &str) -> bool {
    token.len() >= 16 && token.len() <= 128 && token.bytes().all(|b| b.is_ascii_hexdigit())
}

#[derive(Clone)]
pub struct OriginContext {
    pub tg: Option<Arc<Telegram>>,
    pub stream_sem: Arc<Semaphore>,
    pub ext_streams: ExtStore,
}

#[derive(Debug, Serialize)]
pub struct AvailabilityResponse {
    pub enabled: bool,
    pub token: String,
    pub media_kind: String,
    pub total_size: u64,
    pub segment_bytes: u64,
    pub total_segments: u64,
    pub cached_segments: usize,
    pub cached_bytes: u64,
    pub fully_cached: bool,
    pub segments: Vec<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_range_cached: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip_start_seconds: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip_end_seconds: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_clip_bytes: Option<u64>,
}

#[derive(Debug, Deserialize, Default)]
pub struct FillRequest {
    #[serde(default)]
    pub position_seconds: Option<f64>,
    #[serde(default)]
    pub duration_seconds: Option<f64>,
    #[serde(default)]
    pub clip_duration_seconds: Option<f64>,
    #[serde(default)]
    pub start_byte: Option<u64>,
    #[serde(default)]
    pub end_byte: Option<u64>,
    #[serde(default)]
    pub segment: Option<u64>,
    #[serde(default)]
    pub segments: Option<Vec<u64>>,
    #[serde(default)]
    pub count: Option<usize>,
}

#[derive(Debug, Serialize)]
pub struct FillResponse {
    pub status: &'static str,
    pub token: String,
    pub queued_segments: Vec<u64>,
    pub already_cached: Vec<u64>,
    pub skipped_limit: Vec<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip_start_seconds: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip_end_seconds: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_clip_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ClipPlan {
    pub clip_start_seconds: f64,
    pub clip_end_seconds: f64,
    pub byte_start: u64,
    pub byte_end: u64,
    pub total_clip_bytes: u64,
    /// `(chunk_index, byte_start, byte_end)`
    pub chunks: Vec<(u64, u64, u64)>,
}

/// Computes the exact byte range and chunks for a 10–15s clip starting at `position_seconds`
/// using total size, total duration, and estimated bitrate (`total_size / duration_seconds`).
pub fn plan_clip_bytes(
    position_seconds: f64,
    duration_seconds: f64,
    total_size: u64,
    segment_bytes: u64,
    clip_duration_seconds: Option<f64>,
) -> Option<ClipPlan> {
    if !position_seconds.is_finite()
        || !duration_seconds.is_finite()
        || duration_seconds <= 0.0
        || total_size == 0
        || segment_bytes == 0
    {
        return None;
    }
    let pos = position_seconds.clamp(0.0, duration_seconds);
    let remaining = (duration_seconds - pos).max(0.0);
    if remaining < 0.5 {
        return None;
    }
    let target_secs = clip_duration_seconds
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(DEFAULT_CLIP_DURATION_SECS)
        .clamp(MIN_CLIP_DURATION_SECS, MAX_CLIP_DURATION_SECS);
    let effective_secs = target_secs.min(remaining);
    let clip_end_seconds = (pos + effective_secs).min(duration_seconds);

    let bitrate_bps = (total_size as f64) / duration_seconds;
    let byte_start = ((pos / duration_seconds) * (total_size as f64))
        .floor()
        .max(0.0) as u64;
    let byte_start = byte_start.min(total_size - 1);
    let avail_bytes = total_size - byte_start;
    let raw_bytes = (bitrate_bps * effective_secs).ceil().max(1.0) as u64;
    let min_bytes = MIN_CLIP_BYTES.min(avail_bytes);
    let total_clip_bytes = raw_bytes
        .clamp(min_bytes, MAX_CLIP_BYTES)
        .min(avail_bytes);
    if total_clip_bytes == 0 {
        return None;
    }
    let byte_end = byte_start + total_clip_bytes - 1;

    let mut chunks = Vec::new();
    let mut cursor = byte_start;
    let mut idx = 0u64;
    while cursor <= byte_end {
        let piece_end = cursor.saturating_add(segment_bytes - 1).min(byte_end);
        chunks.push((idx, cursor, piece_end));
        idx += 1;
        if piece_end == u64::MAX {
            break;
        }
        cursor = piece_end + 1;
    }

    Some(ClipPlan {
        clip_start_seconds: pos,
        clip_end_seconds,
        byte_start,
        byte_end,
        total_clip_bytes,
        chunks,
    })
}

#[derive(Debug, PartialEq, Eq)]
pub enum FillOutcome {
    Filled { bytes: u64 },
    AlreadyCached,
    Deduplicated,
    OversubscriptionBlocked,
    Disabled,
    Unavailable,
}

struct InflightEntry {
    notify: Notify,
    done: AtomicBool,
}

impl InflightEntry {
    fn new() -> Self {
        Self {
            notify: Notify::new(),
            done: AtomicBool::new(false),
        }
    }
}

struct InflightGuard {
    map: Arc<Mutex<HashMap<(String, u64), Arc<InflightEntry>>>>,
    key: (String, u64),
    entry: Arc<InflightEntry>,
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        self.entry.done.store(true, Ordering::Release);
        self.entry.notify.notify_waiters();
        if let Ok(mut guard) = self.map.try_lock() {
            guard.remove(&self.key);
        } else {
            let map = self.map.clone();
            let key = self.key.clone();
            tokio::spawn(async move {
                let mut guard = map.lock().await;
                guard.remove(&key);
            });
        }
    }
}

#[derive(Default)]
struct BudgetState {
    inflight_bytes: u64,
    active_clip_ids: HashSet<String>,
}

struct BudgetReservation {
    state: Arc<Mutex<BudgetState>>,
    reserved: u64,
    clip_id: Option<String>,
}

impl BudgetReservation {
    async fn release(mut self) {
        if self.reserved == 0 && self.clip_id.is_none() {
            return;
        }
        let amount = self.reserved;
        let clip_id = self.clip_id.take();
        self.reserved = 0;
        let mut guard = self.state.lock().await;
        guard.inflight_bytes = guard.inflight_bytes.saturating_sub(amount);
        if let Some(cid) = clip_id {
            guard.active_clip_ids.remove(&cid);
        }
    }
}

impl Drop for BudgetReservation {
    fn drop(&mut self) {
        if self.reserved == 0 && self.clip_id.is_none() {
            return;
        }
        let amount = self.reserved;
        let clip_id = self.clip_id.take();
        self.reserved = 0;
        if let Ok(mut guard) = self.state.try_lock() {
            guard.inflight_bytes = guard.inflight_bytes.saturating_sub(amount);
            if let Some(cid) = clip_id {
                guard.active_clip_ids.remove(&cid);
            }
        } else {
            let state = self.state.clone();
            tokio::spawn(async move {
                let mut guard = state.lock().await;
                guard.inflight_bytes = guard.inflight_bytes.saturating_sub(amount);
                if let Some(cid) = clip_id {
                    guard.active_clip_ids.remove(&cid);
                }
            });
        }
    }
}

/// Hybrid video segment cache backed by private S3-compatible Cloudflare R2 + SQLite metadata.
#[derive(Clone)]
pub struct R2Cache {
    pub cfg: R2CacheConfig,
    pub db: Arc<Db>,
    pub http: Client,
    fill_sem: Arc<Semaphore>,
    queue_sem: Arc<Semaphore>,
    inflight: Arc<Mutex<HashMap<(String, u64), Arc<InflightEntry>>>>,
    clip_locks: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
    budget: Arc<Mutex<BudgetState>>,
}

impl R2Cache {
    pub fn new(cfg: R2CacheConfig, db: Arc<Db>, http: Client) -> Self {
        let max_fills = cfg.max_concurrent_fills.max(1);
        Self {
            fill_sem: Arc::new(Semaphore::new(max_fills)),
            queue_sem: Arc::new(Semaphore::new(max_fills * 6)),
            inflight: Arc::new(Mutex::new(HashMap::new())),
            clip_locks: Arc::new(Mutex::new(HashMap::new())),
            budget: Arc::new(Mutex::new(BudgetState::default())),
            cfg,
            db,
            http,
        }
    }

    async fn clip_lock_for(&self, cache_key: &str) -> Arc<Mutex<()>> {
        let mut map = self.clip_locks.lock().await;
        map.entry(cache_key.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub fn is_enabled(&self) -> bool {
        self.cfg.enabled
            && self.cfg.endpoint.is_some()
            && self.cfg.bucket.is_some()
            && self.cfg.access_key_id.is_some()
            && self.cfg.secret_access_key.is_some()
    }

    /// Registers (or refreshes) a stream binding in SQLite and returns an opaque `cache_token`.
    /// Preserves any existing cached clips/segments for the same user, media, episode, and stream.
    /// Browser clients receive only this opaque token — never R2 credentials or paths.
    pub fn register_stream(
        &self,
        identity: &CacheIdentity,
        source: StreamSource,
        stream_token: &str,
        mime_type: &str,
        total_size: u64,
    ) -> Result<String, AppError> {
        let now = now_secs() as i64;
        let expires_at = now + self.cfg.ttl_secs as i64;
        let cache_key = identity.cache_key();
        let (source_kind, source_ref) = match source {
            StreamSource::Telegram { selection_token } => ("telegram", selection_token),
            StreamSource::External { ext_token } => ("external", ext_token),
        };
        let normalized_mime = if mime_type.trim().is_empty() {
            "video/mp4".to_string()
        } else {
            mime_type.to_string()
        };

        if let Some(existing) = self.db.get_r2_stream_by_cache_key(&cache_key, now)? {
            self.db.update_r2_stream_binding(
                &existing.cache_token,
                stream_token,
                source_kind,
                &source_ref,
                &normalized_mime,
                total_size,
                now,
                expires_at,
            )?;
            return Ok(existing.cache_token);
        }

        let cache_token = new_opaque_token();
        let rec = R2StreamRecord {
            cache_token: cache_token.clone(),
            stream_token: stream_token.to_string(),
            cache_key,
            user_hash: identity.user.hash.clone(),
            media_kind: identity.media_kind.as_str().to_string(),
            media_id: identity.media_id,
            season: identity.season,
            episode: identity.episode,
            stream_id: identity.stream_id.clone(),
            source_kind: source_kind.to_string(),
            source_ref,
            mime_type: normalized_mime,
            total_size,
            created_at: now,
            last_accessed: now,
            expires_at,
        };
        self.db.insert_r2_stream(&rec)?;
        Ok(cache_token)
    }

    /// Resolves an opaque `cache_token` (or fallback `stream_token`) while enforcing multi-user isolation.
    pub fn resolve_stream_for_user(
        &self,
        token: &str,
        user: &UserScope,
    ) -> Result<R2StreamRecord, AppError> {
        if !is_valid_opaque_token(token) {
            return Err(AppError::NotFound);
        }
        let now = now_secs() as i64;
        let rec = self
            .db
            .get_r2_stream_by_cache_token(token, now)?
            .or(self.db.get_r2_stream_by_stream_token(token, now)?)
            .ok_or(AppError::NotFound)?;

        if rec.user_hash != user.hash {
            return Err(AppError::NotFound);
        }
        Ok(rec)
    }

    /// Resolves by internal stream token (used by `/stream/hls/{token}`).
    pub fn resolve_by_stream_token(
        &self,
        stream_token: &str,
    ) -> Result<Option<R2StreamRecord>, AppError> {
        if !is_valid_opaque_token(stream_token) {
            return Ok(None);
        }
        let now = now_secs() as i64;
        self.db.get_r2_stream_by_stream_token(stream_token, now)
    }

    pub fn availability(
        &self,
        rec: &R2StreamRecord,
        range_header: Option<&str>,
        segment_param: Option<u64>,
    ) -> Result<AvailabilityResponse, AppError> {
        let now = now_secs() as i64;
        let segs = self.db.list_r2_segments(&rec.cache_key, now)?;
        let active_clip = self.db.get_active_r2_clip_by_cache_key(&rec.cache_key, now)?;
        let seg_indices: Vec<u64> = segs.iter().map(|s| s.segment_index).collect();
        let cached_bytes: u64 = segs.iter().map(|s| s.size_bytes).sum();
        let seg_size = self.cfg.segment_bytes;
        let total_segments = if rec.total_size > 0 {
            rec.total_size.div_ceil(seg_size)
        } else {
            0
        };
        let fully_cached = rec.total_size > 0 && is_byte_range_covered(&segs, 0, rec.total_size - 1);

        let requested_range_cached = if !self.is_enabled() {
            Some(false)
        } else if let Some(idx) = segment_param {
            if let Some((s, e)) = segment_bounds(idx, rec.total_size, seg_size) {
                Some(is_byte_range_covered(&segs, s, e))
            } else {
                Some(seg_indices.contains(&idx))
            }
        } else if let Some(rh) = range_header {
            if rec.total_size > 0 {
                match parse_range(Some(rh), rec.total_size) {
                    RangeParse::Single(r) => Some(is_byte_range_covered(&segs, r.start, r.end)),
                    _ => Some(false),
                }
            } else {
                Some(false)
            }
        } else {
            None
        };

        Ok(AvailabilityResponse {
            enabled: self.is_enabled(),
            token: rec.cache_token.clone(),
            media_kind: rec.media_kind.clone(),
            total_size: rec.total_size,
            segment_bytes: seg_size,
            total_segments,
            cached_segments: seg_indices.len(),
            cached_bytes,
            fully_cached,
            segments: seg_indices,
            requested_range_cached,
            clip_id: active_clip.as_ref().map(|c| c.clip_id.clone()),
            clip_start_seconds: active_clip.as_ref().map(|c| c.clip_start_seconds),
            clip_end_seconds: active_clip.as_ref().map(|c| c.clip_end_seconds),
            total_clip_bytes: active_clip.as_ref().map(|c| c.total_clip_bytes),
        })
    }

    /// Queues asynchronous background fill jobs for a 10–15s exit clip (when
    /// `position_seconds` + `duration_seconds` are provided) or explicit segments.
    pub async fn enqueue_fill(
        &self,
        mut rec: R2StreamRecord,
        req: FillRequest,
        origin: OriginContext,
    ) -> Result<FillResponse, AppError> {
        if !self.is_enabled() {
            return Ok(FillResponse {
                status: "disabled",
                token: rec.cache_token,
                queued_segments: Vec::new(),
                already_cached: Vec::new(),
                skipped_limit: Vec::new(),
                clip_id: None,
                clip_start_seconds: None,
                clip_end_seconds: None,
                total_clip_bytes: None,
            });
        }

        if rec.total_size == 0 && rec.source_kind == "external" {
            if let Some((size, mime)) = self.probe_external_size(&rec.source_ref, &origin).await {
                let _ = self.db.update_r2_stream_meta(&rec.cache_key, size, &mime);
                rec.total_size = size;
                if !mime.is_empty() {
                    rec.mime_type = mime;
                }
            }
        }

        if rec.total_size == 0 {
            return Ok(FillResponse {
                status: "unavailable",
                token: rec.cache_token,
                queued_segments: Vec::new(),
                already_cached: Vec::new(),
                skipped_limit: Vec::new(),
                clip_id: None,
                clip_start_seconds: None,
                clip_end_seconds: None,
                total_clip_bytes: None,
            });
        }

        if let (Some(pos), Some(dur)) = (req.position_seconds, req.duration_seconds) {
            let Some(plan) = plan_clip_bytes(
                pos,
                dur,
                rec.total_size,
                self.cfg.segment_bytes,
                req.clip_duration_seconds,
            ) else {
                return Ok(FillResponse {
                    status: "skipped",
                    token: rec.cache_token,
                    queued_segments: Vec::new(),
                    already_cached: Vec::new(),
                    skipped_limit: Vec::new(),
                    clip_id: None,
                    clip_start_seconds: None,
                    clip_end_seconds: None,
                    total_clip_bytes: None,
                });
            };
            if plan.total_clip_bytes >= self.cfg.soft_limit_bytes {
                return Ok(FillResponse {
                    status: "skipped",
                    token: rec.cache_token,
                    queued_segments: Vec::new(),
                    already_cached: Vec::new(),
                    skipped_limit: plan.chunks.iter().map(|(i, _, _)| *i).collect(),
                    clip_id: None,
                    clip_start_seconds: Some(plan.clip_start_seconds),
                    clip_end_seconds: Some(plan.clip_end_seconds),
                    total_clip_bytes: Some(plan.total_clip_bytes),
                });
            }
            let clip_id = new_opaque_token();
            let chunk_indices: Vec<u64> = plan.chunks.iter().map(|(i, _, _)| *i).collect();
            if self.spawn_fill_clip(rec.clone(), clip_id.clone(), plan.clone(), origin.clone()) {
                return Ok(FillResponse {
                    status: "accepted",
                    token: rec.cache_token,
                    queued_segments: chunk_indices,
                    already_cached: Vec::new(),
                    skipped_limit: Vec::new(),
                    clip_id: Some(clip_id),
                    clip_start_seconds: Some(plan.clip_start_seconds),
                    clip_end_seconds: Some(plan.clip_end_seconds),
                    total_clip_bytes: Some(plan.total_clip_bytes),
                });
            }
            return Ok(FillResponse {
                status: "unavailable",
                token: rec.cache_token,
                queued_segments: Vec::new(),
                already_cached: Vec::new(),
                skipped_limit: chunk_indices,
                clip_id: None,
                clip_start_seconds: Some(plan.clip_start_seconds),
                clip_end_seconds: Some(plan.clip_end_seconds),
                total_clip_bytes: Some(plan.total_clip_bytes),
            });
        }

        let total_segments = rec.total_size.div_ceil(self.cfg.segment_bytes);
        let requested =
            select_fill_segments(&req, rec.total_size, self.cfg.segment_bytes, total_segments);
        let now = now_secs() as i64;

        let mut queued_segments = Vec::new();
        let mut already_cached = Vec::new();
        let mut skipped_limit = Vec::new();

        for seg_idx in requested {
            if self
                .db
                .get_r2_segment(&rec.cache_key, seg_idx, now)?
                .is_some()
            {
                already_cached.push(seg_idx);
                continue;
            }
            let Some((start, end)) =
                segment_bounds(seg_idx, rec.total_size, self.cfg.segment_bytes)
            else {
                continue;
            };
            let seg_len = end - start + 1;
            if seg_len >= self.cfg.soft_limit_bytes {
                skipped_limit.push(seg_idx);
                continue;
            }
            if self.spawn_fill_segment(rec.clone(), seg_idx, origin.clone()) {
                queued_segments.push(seg_idx);
            } else {
                skipped_limit.push(seg_idx);
            }
        }

        Ok(FillResponse {
            status: "accepted",
            token: rec.cache_token,
            queued_segments,
            already_cached,
            skipped_limit,
            clip_id: None,
            clip_start_seconds: None,
            clip_end_seconds: None,
            total_clip_bytes: None,
        })
    }

    pub fn spawn_fill_clip(
        &self,
        rec: R2StreamRecord,
        clip_id: String,
        plan: ClipPlan,
        origin: OriginContext,
    ) -> bool {
        if !self.is_enabled() {
            return false;
        }
        let Ok(queue_permit) = self.queue_sem.clone().try_acquire_owned() else {
            tracing::warn!(
                event = "r2_cache_error",
                op = "enqueue_clip_fill",
                detail = "fill queue saturated",
                "r2 cache clip fill skipped to avoid oversubscription"
            );
            return false;
        };
        let cache = self.clone();
        tokio::spawn(async move {
            let _queue_permit = queue_permit;
            let _ = cache
                .fill_clip_inner(&rec, &clip_id, &plan, &origin)
                .await;
        });
        true
    }

    /// Fills an entire 10–15s logical clip atomically (replacing any previous clip
    /// for the same user + stream) and awaits completion.
    pub async fn fill_clip_and_wait(
        &self,
        rec: &R2StreamRecord,
        plan: &ClipPlan,
        origin: &OriginContext,
    ) -> FillOutcome {
        let clip_id = new_opaque_token();
        self.fill_clip_inner(rec, &clip_id, plan, origin).await
    }

    async fn fill_clip_inner(
        &self,
        rec: &R2StreamRecord,
        clip_id: &str,
        plan: &ClipPlan,
        origin: &OriginContext,
    ) -> FillOutcome {
        if !self.is_enabled() || rec.total_size == 0 || plan.total_clip_bytes == 0 {
            return FillOutcome::Disabled;
        }
        if plan.total_clip_bytes >= self.cfg.soft_limit_bytes {
            return FillOutcome::OversubscriptionBlocked;
        }

        // Serialize concurrent replacements targeting the exact same (user, media, episode, stream).
        let clip_lock = self.clip_lock_for(&rec.cache_key).await;
        let _clip_guard = clip_lock.lock().await;

        let Ok(_fill_permit) = self.fill_sem.clone().acquire_owned().await else {
            return FillOutcome::Unavailable;
        };

        // Reserve space for the ENTIRE clip before uploading, replacing any previous clip
        // for this cache_key and evicting old clips (user-first, then global LRU) if needed.
        let reservation = match self
            .reserve_for_clip(
                &rec.user_hash,
                plan.total_clip_bytes,
                Some(&rec.cache_key),
                Some(clip_id),
            )
            .await
        {
            Ok(Some(r)) => r,
            Ok(None) => return FillOutcome::OversubscriptionBlocked,
            Err(e) => {
                tracing::warn!(
                    event = "r2_cache_error",
                    op = "clip_budget_reserve",
                    detail = %sanitize_error(&e.to_string()),
                    "r2 cache clip budget check failed"
                );
                return FillOutcome::Unavailable;
            }
        };

        let mut uploaded_keys: Vec<String> = Vec::with_capacity(plan.chunks.len());
        let mut staged_segments: Vec<R2SegmentRecord> = Vec::with_capacity(plan.chunks.len());
        let ts = now_secs() as i64;
        let expires_at = ts + self.cfg.ttl_secs as i64;

        for &(chunk_idx, piece_start, piece_end) in &plan.chunks {
            let expected_len = piece_end - piece_start + 1;
            let data = match self
                .fetch_origin_bytes(rec, piece_start, piece_end, origin, true)
                .await
            {
                Ok(bytes) if bytes.len() as u64 == expected_len => bytes,
                Ok(bytes) => {
                    tracing::warn!(
                        event = "r2_cache_error",
                        op = "clip_origin_length_mismatch",
                        expected = expected_len,
                        actual = bytes.len(),
                        segment = chunk_idx,
                        "r2 cache clip fill aborted on partial origin read"
                    );
                    self.rollback_r2_objects(&uploaded_keys).await;
                    reservation.release().await;
                    return FillOutcome::Unavailable;
                }
                Err(e) => {
                    tracing::warn!(
                        event = "r2_cache_error",
                        op = "clip_origin_fetch",
                        media_kind = %rec.media_kind,
                        media_id = rec.media_id,
                        segment = chunk_idx,
                        detail = %sanitize_error(&e.to_string()),
                        "r2 cache clip origin fetch failed"
                    );
                    self.rollback_r2_objects(&uploaded_keys).await;
                    reservation.release().await;
                    return FillOutcome::Unavailable;
                }
            };

            let object_key = clip_object_key(&self.cfg.key_prefix, rec, clip_id, chunk_idx);
            if let Err(e) = self.s3_put_object(&object_key, &data, &rec.mime_type).await {
                tracing::warn!(
                    event = "r2_cache_error",
                    op = "clip_r2_put",
                    media_kind = %rec.media_kind,
                    media_id = rec.media_id,
                    segment = chunk_idx,
                    detail = %sanitize_error(&e.to_string()),
                    "r2 cache clip upload failed"
                );
                self.rollback_r2_objects(&uploaded_keys).await;
                reservation.release().await;
                return FillOutcome::Unavailable;
            }
            uploaded_keys.push(object_key.clone());
            staged_segments.push(R2SegmentRecord {
                object_key,
                clip_id: clip_id.to_string(),
                cache_key: rec.cache_key.clone(),
                segment_index: chunk_idx,
                byte_start: piece_start,
                byte_end: piece_end,
                size_bytes: expected_len,
                created_at: ts,
                last_accessed: ts,
                expires_at,
            });
        }

        let clip_rec = R2ClipRecord {
            clip_id: clip_id.to_string(),
            cache_key: rec.cache_key.clone(),
            user_hash: rec.user_hash.clone(),
            media_kind: rec.media_kind.clone(),
            media_id: rec.media_id,
            season: rec.season,
            episode: rec.episode,
            stream_id: rec.stream_id.clone(),
            clip_start_seconds: plan.clip_start_seconds,
            clip_end_seconds: plan.clip_end_seconds,
            total_clip_bytes: plan.total_clip_bytes,
            created_at: ts,
            updated_at: ts,
            last_accessed_at: ts,
            expires_at,
        };

        if let Err(e) = self.db.commit_r2_clip(&clip_rec, &staged_segments) {
            tracing::warn!(
                event = "r2_cache_error",
                op = "db_commit_clip",
                detail = %sanitize_error(&e.to_string()),
                "r2 cache clip metadata commit failed"
            );
            self.rollback_r2_objects(&uploaded_keys).await;
            reservation.release().await;
            return FillOutcome::Unavailable;
        }

        reservation.release().await;
        let _ = self.enforce_soft_limit(None).await;

        tracing::info!(
            event = "r2_cache_fill",
            media_kind = %rec.media_kind,
            media_id = rec.media_id,
            season = rec.season,
            episode = rec.episode,
            bytes = plan.total_clip_bytes,
            chunks = staged_segments.len(),
            "r2 cache clip filled"
        );

        FillOutcome::Filled {
            bytes: plan.total_clip_bytes,
        }
    }

    async fn rollback_r2_objects(&self, keys: &[String]) {
        for key in keys {
            if let Err(e) = self.s3_delete_object(key).await {
                tracing::warn!(
                    event = "r2_cache_error",
                    op = "rollback_r2_delete",
                    detail = %sanitize_error(&e.to_string()),
                    "failed to roll back r2 object"
                );
            }
        }
    }

    /// Spawns an asynchronous background fill if queue capacity permits.
    pub fn spawn_fill_segment(
        &self,
        rec: R2StreamRecord,
        segment_index: u64,
        origin: OriginContext,
    ) -> bool {
        if !self.is_enabled() {
            return false;
        }
        let Ok(queue_permit) = self.queue_sem.clone().try_acquire_owned() else {
            tracing::warn!(
                event = "r2_cache_error",
                op = "enqueue_fill",
                detail = "fill queue saturated",
                "r2 cache fill skipped to avoid oversubscription"
            );
            return false;
        };
        let cache = self.clone();
        tokio::spawn(async move {
            let _queue_permit = queue_permit;
            let _ = cache
                .fill_segment_inner(&rec, segment_index, &origin, false)
                .await;
        });
        true
    }

    /// Fills a single segment and awaits completion (useful for deterministic tests and segment fills).
    pub async fn fill_segment_and_wait(
        &self,
        rec: &R2StreamRecord,
        segment_index: u64,
        origin: &OriginContext,
    ) -> FillOutcome {
        self.fill_segment_inner(rec, segment_index, origin, true)
            .await
    }

    async fn fill_segment_inner(
        &self,
        rec: &R2StreamRecord,
        segment_index: u64,
        origin: &OriginContext,
        wait_if_inflight: bool,
    ) -> FillOutcome {
        if !self.is_enabled() || rec.total_size == 0 {
            return FillOutcome::Disabled;
        }
        let Some((seg_start, seg_end)) =
            segment_bounds(segment_index, rec.total_size, self.cfg.segment_bytes)
        else {
            return FillOutcome::Unavailable;
        };
        let seg_len = seg_end - seg_start + 1;
        if seg_len >= self.cfg.soft_limit_bytes {
            return FillOutcome::OversubscriptionBlocked;
        }

        let now = now_secs() as i64;
        if let Ok(Some(_)) = self.db.get_r2_segment(&rec.cache_key, segment_index, now) {
            return FillOutcome::AlreadyCached;
        }

        // Singleflight per (cache_key, segment_index).
        let sf_key = (rec.cache_key.clone(), segment_index);
        let entry = {
            let mut map = self.inflight.lock().await;
            if let Some(existing) = map.get(&sf_key).cloned() {
                drop(map);
                if wait_if_inflight && !existing.done.load(Ordering::Acquire) {
                    existing.notify.notified().await;
                    let after_now = now_secs() as i64;
                    if let Ok(Some(_)) =
                        self.db
                            .get_r2_segment(&rec.cache_key, segment_index, after_now)
                    {
                        return FillOutcome::AlreadyCached;
                    }
                }
                return FillOutcome::Deduplicated;
            }
            let entry = Arc::new(InflightEntry::new());
            map.insert(sf_key.clone(), entry.clone());
            entry
        };
        let _sf_guard = InflightGuard {
            map: self.inflight.clone(),
            key: sf_key,
            entry,
        };

        let now = now_secs() as i64;
        if let Ok(Some(_)) = self.db.get_r2_segment(&rec.cache_key, segment_index, now) {
            return FillOutcome::AlreadyCached;
        }

        let Ok(_fill_permit) = self.fill_sem.clone().acquire_owned().await else {
            return FillOutcome::Unavailable;
        };

        let clip_id = format!("seg:{}", rec.cache_key);
        let object_key = stream_object_key(&self.cfg.key_prefix, rec, segment_index);
        let reservation = match self
            .reserve_for_clip(&rec.user_hash, seg_len, None, Some(&clip_id))
            .await
        {
            Ok(Some(r)) => r,
            Ok(None) => return FillOutcome::OversubscriptionBlocked,
            Err(e) => {
                tracing::warn!(
                    event = "r2_cache_error",
                    op = "budget_reserve",
                    detail = %sanitize_error(&e.to_string()),
                    "r2 cache budget check failed"
                );
                return FillOutcome::Unavailable;
            }
        };

        let data = match self
            .fetch_origin_bytes(rec, seg_start, seg_end, origin, true)
            .await
        {
            Ok(bytes) if !bytes.is_empty() => bytes,
            Ok(_) => {
                reservation.release().await;
                return FillOutcome::Unavailable;
            }
            Err(e) => {
                tracing::warn!(
                    event = "r2_cache_error",
                    op = "origin_fetch",
                    media_kind = %rec.media_kind,
                    media_id = rec.media_id,
                    segment = segment_index,
                    detail = %sanitize_error(&e.to_string()),
                    "r2 cache fill origin fetch failed"
                );
                reservation.release().await;
                return FillOutcome::Unavailable;
            }
        };

        if data.len() as u64 != seg_len {
            tracing::warn!(
                event = "r2_cache_error",
                op = "origin_length_mismatch",
                expected = seg_len,
                actual = data.len(),
                segment = segment_index,
                "r2 cache fill aborted on partial origin read"
            );
            reservation.release().await;
            return FillOutcome::Unavailable;
        }

        if let Err(e) = self.s3_put_object(&object_key, &data, &rec.mime_type).await {
            tracing::warn!(
                event = "r2_cache_error",
                op = "r2_put",
                media_kind = %rec.media_kind,
                media_id = rec.media_id,
                segment = segment_index,
                detail = %sanitize_error(&e.to_string()),
                "r2 cache fill upload failed"
            );
            reservation.release().await;
            return FillOutcome::Unavailable;
        }

        let ts = now_secs() as i64;
        let existing_segs = self
            .db
            .list_r2_segments_by_clip(&clip_id)
            .unwrap_or_default();
        let existing_total: u64 = existing_segs.iter().map(|s| s.size_bytes).sum();
        let clip_rec = R2ClipRecord {
            clip_id: clip_id.clone(),
            cache_key: rec.cache_key.clone(),
            user_hash: rec.user_hash.clone(),
            media_kind: rec.media_kind.clone(),
            media_id: rec.media_id,
            season: rec.season,
            episode: rec.episode,
            stream_id: rec.stream_id.clone(),
            clip_start_seconds: 0.0,
            clip_end_seconds: 0.0,
            total_clip_bytes: existing_total.saturating_add(seg_len),
            created_at: existing_segs.first().map(|s| s.created_at).unwrap_or(ts),
            updated_at: ts,
            last_accessed_at: ts,
            expires_at: ts + self.cfg.ttl_secs as i64,
        };
        let seg_rec = R2SegmentRecord {
            object_key: object_key.clone(),
            clip_id,
            cache_key: rec.cache_key.clone(),
            segment_index,
            byte_start: seg_start,
            byte_end: seg_end,
            size_bytes: seg_len,
            created_at: ts,
            last_accessed: ts,
            expires_at: ts + self.cfg.ttl_secs as i64,
        };
        if let Err(e) = self.db.commit_r2_clip(&clip_rec, &[seg_rec]) {
            tracing::warn!(
                event = "r2_cache_error",
                op = "db_upsert_segment",
                detail = %sanitize_error(&e.to_string()),
                "r2 cache metadata write failed"
            );
            let _ = self.s3_delete_object(&object_key).await;
            reservation.release().await;
            return FillOutcome::Unavailable;
        }
        reservation.release().await;

        let _ = self.enforce_soft_limit(None).await;

        tracing::info!(
            event = "r2_cache_fill",
            media_kind = %rec.media_kind,
            media_id = rec.media_id,
            season = rec.season,
            episode = rec.episode,
            segment = segment_index,
            bytes = seg_len,
            "r2 cache segment filled"
        );

        FillOutcome::Filled { bytes: seg_len }
    }

    /// Reserves `needed_bytes` for an entire clip after replacing any previous clip
    /// for `cache_key_to_replace` and running user-priority then global-LRU eviction
    /// so `stored + inflight + needed < soft_limit_bytes`.
    async fn reserve_for_clip(
        &self,
        user_hash: &str,
        needed_bytes: u64,
        cache_key_to_replace: Option<&str>,
        active_clip_id: Option<&str>,
    ) -> Result<Option<BudgetReservation>, AppError> {
        if needed_bytes >= self.cfg.soft_limit_bytes {
            return Ok(None);
        }
        let mut budget = self.budget.lock().await;
        if let Some(ck) = cache_key_to_replace {
            let old_clips = self.db.list_r2_clips_by_cache_key(ck)?;
            for old in old_clips {
                if !budget.active_clip_ids.contains(&old.clip_id) {
                    self.delete_clip_everywhere(&old.clip_id).await?;
                }
            }
        }
        self.evict_until_under_target(&budget, Some(user_hash), needed_bytes)
            .await?;

        let stored = self.db.r2_total_bytes()?;
        if stored
            .saturating_add(budget.inflight_bytes)
            .saturating_add(needed_bytes)
            >= self.cfg.soft_limit_bytes
        {
            return Ok(None);
        }

        budget.inflight_bytes = budget.inflight_bytes.saturating_add(needed_bytes);
        if let Some(cid) = active_clip_id {
            budget.active_clip_ids.insert(cid.to_string());
        }
        Ok(Some(BudgetReservation {
            state: self.budget.clone(),
            reserved: needed_bytes,
            clip_id: active_clip_id.map(str::to_string),
        }))
    }

    /// Enforces `R2_CACHE_SOFT_LIMIT_BYTES` by evicting expired then LRU clips until total < limit.
    pub async fn enforce_soft_limit(
        &self,
        _exclude_object_key: Option<&str>,
    ) -> Result<usize, AppError> {
        let budget = self.budget.lock().await;
        self.evict_until_under_target(&budget, None, 0).await
    }

    /// Periodic cleanup for expired streams, clips, and orphaned segments.
    pub async fn cleanup_expired(&self) -> Result<usize, AppError> {
        let now = now_secs() as i64;
        let _ = self.db.delete_expired_r2_streams(now)?;
        let budget = self.budget.lock().await;
        let mut evicted = 0usize;
        let mut freed_bytes = 0u64;
        loop {
            let expired = self.db.list_expired_r2_clips(now, 32)?;
            if expired.is_empty() {
                break;
            }
            let mut progressed = false;
            for clip in expired {
                if budget.active_clip_ids.contains(&clip.clip_id) {
                    continue;
                }
                match self.delete_clip_everywhere(&clip.clip_id).await {
                    Ok(freed) => {
                        evicted += 1;
                        freed_bytes += freed;
                        progressed = true;
                    }
                    Err(e) => {
                        tracing::warn!(
                            event = "r2_cache_error",
                            op = "ttl_delete",
                            detail = %sanitize_error(&e.to_string()),
                            "r2 cache ttl cleanup failed"
                        );
                    }
                }
            }
            if !progressed {
                break;
            }
        }
        // Defensive sweep: remove expired or orphaned segments whose parent clip no longer exists.
        if let Ok(orphans) = self.db.list_orphaned_r2_segments(32) {
            for seg in orphans {
                if seg.expires_at <= now || seg.clip_id.is_empty() {
                    if let Ok(freed) = self.delete_segment_everywhere(&seg.object_key).await {
                        evicted += 1;
                        freed_bytes += freed;
                    }
                }
            }
        }
        drop(budget);
        if evicted > 0 {
            let total = self.db.r2_total_bytes().unwrap_or(0);
            tracing::info!(
                event = "r2_cache_eviction",
                reason = "ttl",
                evicted_clips = evicted,
                freed_bytes,
                total_bytes = total,
                soft_limit_bytes = self.cfg.soft_limit_bytes,
                "r2 cache ttl eviction"
            );
        }
        Ok(evicted)
    }

    async fn evict_until_under_target(
        &self,
        budget: &BudgetState,
        user_hash: Option<&str>,
        needed_bytes: u64,
    ) -> Result<usize, AppError> {
        let now = now_secs() as i64;
        let mut evicted_count = 0usize;
        let mut freed_total = 0u64;

        let needs_more_space = |stored: u64| {
            stored
                .saturating_add(budget.inflight_bytes)
                .saturating_add(needed_bytes)
                >= self.cfg.soft_limit_bytes
        };

        // Step 1: Purge expired clips first when approaching the 9.9 GB safety limit.
        loop {
            let stored = self.db.r2_total_bytes()?;
            if !needs_more_space(stored) {
                break;
            }
            let expired = self.db.list_expired_r2_clips(now, 16)?;
            if expired.is_empty() {
                break;
            }
            let mut progressed = false;
            for clip in expired {
                if budget.active_clip_ids.contains(&clip.clip_id) {
                    continue;
                }
                match self.delete_clip_everywhere(&clip.clip_id).await {
                    Ok(freed) => {
                        evicted_count += 1;
                        freed_total += freed;
                        progressed = true;
                        if !needs_more_space(self.db.r2_total_bytes()?) {
                            break;
                        }
                    }
                    Err(e) => {
                        tracing::warn!(
                            event = "r2_cache_error",
                            op = "evict_expired",
                            detail = %sanitize_error(&e.to_string()),
                            "r2 cache expired eviction failed"
                        );
                        return Err(e);
                    }
                }
            }
            if !progressed {
                break;
            }
        }

        // Step 2: Prioritize evicting the current user's oldest clip(s) before touching other users.
        if let Some(uh) = user_hash {
            loop {
                let stored = self.db.r2_total_bytes()?;
                if !needs_more_space(stored) {
                    break;
                }
                let candidates = self.db.list_user_lru_r2_clips(uh, 16)?;
                if candidates.is_empty() {
                    break;
                }
                let mut progressed = false;
                for clip in candidates {
                    if budget.active_clip_ids.contains(&clip.clip_id) {
                        continue;
                    }
                    if !needs_more_space(self.db.r2_total_bytes()?) {
                        break;
                    }
                    match self.delete_clip_everywhere(&clip.clip_id).await {
                        Ok(freed) => {
                            evicted_count += 1;
                            freed_total += freed;
                            progressed = true;
                        }
                        Err(e) => {
                            tracing::warn!(
                                event = "r2_cache_error",
                                op = "evict_user_lru",
                                detail = %sanitize_error(&e.to_string()),
                                "r2 cache user lru eviction failed"
                            );
                            return Err(e);
                        }
                    }
                }
                if !progressed {
                    break;
                }
            }
        }

        // Step 3: Fallback to global LRU clips only if user-scoped eviction was insufficient.
        loop {
            let stored = self.db.r2_total_bytes()?;
            if !needs_more_space(stored) {
                break;
            }
            let candidates = self.db.list_global_lru_r2_clips(16)?;
            if candidates.is_empty() {
                break;
            }
            let mut progressed = false;
            for clip in candidates {
                if budget.active_clip_ids.contains(&clip.clip_id) {
                    continue;
                }
                if !needs_more_space(self.db.r2_total_bytes()?) {
                    break;
                }
                match self.delete_clip_everywhere(&clip.clip_id).await {
                    Ok(freed) => {
                        evicted_count += 1;
                        freed_total += freed;
                        progressed = true;
                    }
                    Err(e) => {
                        tracing::warn!(
                            event = "r2_cache_error",
                            op = "evict_global_lru",
                            detail = %sanitize_error(&e.to_string()),
                            "r2 cache global lru eviction failed"
                        );
                        return Err(e);
                    }
                }
            }
            if !progressed {
                break;
            }
        }

        if evicted_count > 0 {
            let total_after = self.db.r2_total_bytes().unwrap_or(0);
            tracing::info!(
                event = "r2_cache_eviction",
                reason = "lru",
                evicted_clips = evicted_count,
                freed_bytes = freed_total,
                total_bytes = total_after,
                soft_limit_bytes = self.cfg.soft_limit_bytes,
                "r2 cache lru eviction"
            );
        }
        Ok(evicted_count)
    }

    /// Deletes an entire logical clip: all R2 objects first, then each SQLite segment row,
    /// and finally the `r2_clips` metadata row. If an R2 deletion fails, stops immediately
    /// without removing the corresponding SQLite rows so no R2 object is left orphaned.
    async fn delete_clip_everywhere(&self, clip_id: &str) -> Result<u64, AppError> {
        let segments = self.db.list_r2_segments_by_clip(clip_id)?;
        let mut freed = 0u64;
        for seg in segments {
            let deleted = self.delete_segment_everywhere(&seg.object_key).await?;
            freed = freed.saturating_add(deleted);
        }
        self.db.delete_r2_clip_row(clip_id)?;
        Ok(freed)
    }

    async fn delete_segment_everywhere(&self, object_key: &str) -> Result<u64, AppError> {
        if self.is_enabled() {
            self.s3_delete_object(object_key).await?;
        }
        self.db.delete_r2_segment(object_key)
    }

    fn hls_segment_keys(&self, parent: &R2StreamRecord, target_url: &str) -> (String, String) {
        let seg_hash = sha256_hex(target_url.as_bytes());
        let stream_id = format!("hls:{}", &seg_hash[..24]);
        let stream_hash = sha256_hex(stream_id.as_bytes());
        let cache_key = sha256_hex(
            format!(
                "{}|{}|{}|{}|{}|{}",
                parent.user_hash,
                parent.media_kind,
                parent.media_id,
                parent.season,
                parent.episode,
                &stream_hash[..24]
            )
            .as_bytes(),
        );
        let object_key = object_key_from_parts(
            &self.cfg.key_prefix,
            &parent.user_hash,
            &parent.media_kind,
            parent.media_id,
            parent.season,
            parent.episode,
            &stream_hash[..24],
            0,
        );
        (cache_key, object_key)
    }

    /// Checks R2 for a cached HLS media segment before contacting upstream.
    pub async fn try_serve_hls_hit(
        &self,
        stream_token: &str,
        user: &UserScope,
        target_url: &str,
        method: Method,
    ) -> Option<Response> {
        if !self.is_enabled() {
            return None;
        }
        let parent = self.resolve_by_stream_token(stream_token).ok().flatten()?;
        if parent.user_hash != user.hash {
            return None;
        }
        let (seg_cache_key, _) = self.hls_segment_keys(&parent, target_url);
        let now = now_secs() as i64;
        let seg_rec = self
            .db
            .get_r2_segment(&seg_cache_key, 0, now)
            .ok()
            .flatten()?;
        if seg_rec.size_bytes == 0 {
            return None;
        }
        if method == Method::HEAD {
            return Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "video/mp2t")
                .header(header::CONTENT_LENGTH, seg_rec.size_bytes.to_string())
                .header("X-Cache-Status", "HIT")
                .body(Body::empty())
                .ok();
        }
        let mut r2_stream = match self
            .s3_get_range(&seg_rec.object_key, 0, seg_rec.size_bytes - 1)
            .await
        {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!(
                    event = "r2_cache_error",
                    op = "hls_r2_get",
                    media_kind = %parent.media_kind,
                    media_id = parent.media_id,
                    detail = %sanitize_error(&e.to_string()),
                    "r2 hls segment get failed, falling back to origin"
                );
                if matches!(e, AppError::NotFound) {
                    let _ = self.db.delete_r2_segment(&seg_rec.object_key);
                }
                return None;
            }
        };
        let mut buf = Vec::with_capacity(seg_rec.size_bytes as usize);
        while let Some(chunk_res) = r2_stream.next().await {
            match chunk_res {
                Ok(chunk) => buf.extend_from_slice(&chunk),
                Err(e) => {
                    tracing::warn!(
                        event = "r2_cache_error",
                        op = "hls_r2_stream",
                        detail = %sanitize_error(&e.to_string()),
                        "r2 hls segment stream failed, falling back to origin"
                    );
                    return None;
                }
            }
        }
        if buf.len() as u64 != seg_rec.size_bytes {
            return None;
        }
        let touch_now = now_secs() as i64;
        let _ = self.db.touch_r2_segment(&seg_rec.object_key, touch_now);
        if !seg_rec.clip_id.is_empty() {
            let _ = self.db.touch_r2_clip(
                &seg_rec.clip_id,
                touch_now,
                touch_now + self.cfg.ttl_secs as i64,
            );
        }
        tracing::info!(
            event = "r2_cache_hit",
            media_kind = %parent.media_kind,
            media_id = parent.media_id,
            season = parent.season,
            episode = parent.episode,
            segment = 0,
            bytes = seg_rec.size_bytes,
            "r2 cache hls segment hit"
        );
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "video/mp2t")
            .header(header::CONTENT_LENGTH, seg_rec.size_bytes.to_string())
            .header("X-Cache-Status", "HIT")
            .body(Body::from(buf))
            .ok()
    }

    /// Queues an async background fill for an HLS media segment on cache miss.
    pub fn spawn_fill_hls_segment(
        &self,
        stream_token: &str,
        user: &UserScope,
        target_url: String,
        referer: Option<String>,
        origin: Option<String>,
        content_type: String,
    ) {
        if !self.is_enabled() || !self.cfg.fill_on_miss {
            return;
        }
        let Ok(Some(parent)) = self.resolve_by_stream_token(stream_token) else {
            return;
        };
        if parent.user_hash != user.hash {
            return;
        }
        let Ok(queue_permit) = self.queue_sem.clone().try_acquire_owned() else {
            return;
        };
        let cache = self.clone();
        tokio::spawn(async move {
            let _queue_permit = queue_permit;
            cache
                .fill_hls_segment_inner(
                    &parent,
                    &target_url,
                    referer.as_deref(),
                    origin.as_deref(),
                    &content_type,
                )
                .await;
        });
    }

    async fn fill_hls_segment_inner(
        &self,
        parent: &R2StreamRecord,
        target_url: &str,
        referer: Option<&str>,
        origin: Option<&str>,
        content_type: &str,
    ) {
        let (seg_cache_key, object_key) = self.hls_segment_keys(parent, target_url);
        let now = now_secs() as i64;
        if let Ok(Some(_)) = self.db.get_r2_segment(&seg_cache_key, 0, now) {
            return;
        }
        let sf_key = (seg_cache_key.clone(), 0u64);
        let entry = {
            let mut map = self.inflight.lock().await;
            if map.contains_key(&sf_key) {
                return;
            }
            let entry = Arc::new(InflightEntry::new());
            map.insert(sf_key.clone(), entry.clone());
            entry
        };
        let _sf_guard = InflightGuard {
            map: self.inflight.clone(),
            key: sf_key,
            entry,
        };
        let Ok(_fill_permit) = self.fill_sem.clone().acquire_owned().await else {
            return;
        };
        let mut req = self.http.get(target_url);
        if let Some(r) = referer {
            req = req.header(reqwest::header::REFERER, r);
        }
        if let Some(o) = origin {
            req = req.header(reqwest::header::ORIGIN, o);
        }
        let Ok(resp) = req
            .timeout(Duration::from_millis(self.cfg.request_timeout_ms))
            .send()
            .await
        else {
            return;
        };
        if !resp.status().is_success() {
            return;
        }
        if let Some(cl) = resp
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
        {
            if cl > self.cfg.segment_bytes || cl >= self.cfg.soft_limit_bytes {
                return;
            }
        }
        let mut bytes = Vec::new();
        let mut s = resp.bytes_stream();
        while let Some(chunk_res) = s.next().await {
            let Ok(chunk) = chunk_res else {
                return;
            };
            if (bytes.len() + chunk.len()) as u64 > self.cfg.segment_bytes {
                return;
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.is_empty() {
            return;
        }
        let len = bytes.len() as u64;
        let clip_id = format!("hls:{}", seg_cache_key);
        let Ok(Some(reservation)) = self
            .reserve_for_clip(&parent.user_hash, len, Some(&seg_cache_key), Some(&clip_id))
            .await
        else {
            return;
        };
        let mime = if content_type.trim().is_empty() {
            "video/mp2t"
        } else {
            content_type
        };
        if let Err(e) = self.s3_put_object(&object_key, &bytes, mime).await {
            tracing::warn!(
                event = "r2_cache_error",
                op = "hls_r2_put",
                detail = %sanitize_error(&e.to_string()),
                "r2 hls segment upload failed"
            );
            reservation.release().await;
            return;
        }
        let ts = now_secs() as i64;
        let expires_at = ts + self.cfg.ttl_secs as i64;
        let clip_rec = R2ClipRecord {
            clip_id: clip_id.clone(),
            cache_key: seg_cache_key.clone(),
            user_hash: parent.user_hash.clone(),
            media_kind: parent.media_kind.clone(),
            media_id: parent.media_id,
            season: parent.season,
            episode: parent.episode,
            stream_id: parent.stream_id.clone(),
            clip_start_seconds: 0.0,
            clip_end_seconds: 0.0,
            total_clip_bytes: len,
            created_at: ts,
            updated_at: ts,
            last_accessed_at: ts,
            expires_at,
        };
        let seg_rec = R2SegmentRecord {
            object_key: object_key.clone(),
            clip_id,
            cache_key: seg_cache_key,
            segment_index: 0,
            byte_start: 0,
            byte_end: len - 1,
            size_bytes: len,
            created_at: ts,
            last_accessed: ts,
            expires_at,
        };
        if self.db.commit_r2_clip(&clip_rec, &[seg_rec]).is_err() {
            let _ = self.s3_delete_object(&object_key).await;
            reservation.release().await;
            return;
        }
        reservation.release().await;
        let _ = self.enforce_soft_limit(None).await;
        tracing::info!(
            event = "r2_cache_fill",
            media_kind = %parent.media_kind,
            media_id = parent.media_id,
            season = parent.season,
            episode = parent.episode,
            segment = 0,
            bytes = len,
            "r2 cache hls segment filled"
        );
    }

    /// Serves an HTTP GET/HEAD Range or segment request using R2 on hit and origin pass-through on miss.
    pub async fn serve_stream(
        &self,
        mut rec: R2StreamRecord,
        method: Method,
        range_header: Option<&str>,
        segment_param: Option<u64>,
        origin: OriginContext,
    ) -> Result<Response, AppError> {
        if rec.total_size == 0 && rec.source_kind == "external" {
            if let Some((size, mime)) = self.probe_external_size(&rec.source_ref, &origin).await {
                let _ = self.db.update_r2_stream_meta(&rec.cache_key, size, &mime);
                rec.total_size = size;
                if !mime.is_empty() {
                    rec.mime_type = mime;
                }
            }
        }

        // Unknown-size external streams cannot be byte-segmented ahead of time; pass through directly.
        if rec.total_size == 0 {
            return self
                .passthrough_external_unknown(&rec, method, range_header, &origin)
                .await;
        }

        let total = rec.total_size;
        let seg_size = self.cfg.segment_bytes;
        let (status, start, end, content_range) = if let Some(rh) = range_header {
            match parse_range(Some(rh), total) {
                RangeParse::Unsatisfiable => {
                    return Ok(Response::builder()
                        .status(StatusCode::RANGE_NOT_SATISFIABLE)
                        .header(header::CONTENT_RANGE, format!("bytes */{total}"))
                        .header(header::ACCEPT_RANGES, "bytes")
                        .body(Body::empty())
                        .unwrap());
                }
                RangeParse::None => (StatusCode::OK, 0u64, total - 1, None),
                RangeParse::Single(r) => (
                    StatusCode::PARTIAL_CONTENT,
                    r.start,
                    r.end,
                    Some(format!("bytes {}-{}/{}", r.start, r.end, total)),
                ),
            }
        } else if let Some(seg_idx) = segment_param {
            let Some((s, e)) = segment_bounds(seg_idx, total, seg_size) else {
                return Err(AppError::NotFound);
            };
            (
                StatusCode::PARTIAL_CONTENT,
                s,
                e,
                Some(format!("bytes {s}-{e}/{total}")),
            )
        } else {
            (StatusCode::OK, 0u64, total - 1, None)
        };

        let length = end - start + 1;
        let now = now_secs() as i64;
        let segs = if self.is_enabled() {
            self.db.list_r2_segments(&rec.cache_key, now)?
        } else {
            Vec::new()
        };
        let pieces = build_range_pieces(start, end, &segs);

        let cache_status = if !self.is_enabled() {
            "BYPASS"
        } else {
            let cached_count = pieces
                .iter()
                .filter(|p| matches!(p, RangePiece::Cached { .. }))
                .count();
            if cached_count == pieces.len() && !pieces.is_empty() {
                "HIT"
            } else if cached_count > 0 {
                "PARTIAL"
            } else {
                "MISS"
            }
        };

        let mime = if rec.mime_type.trim().is_empty() {
            "video/mp4".to_string()
        } else {
            rec.mime_type.clone()
        };

        let mut builder = Response::builder()
            .status(status)
            .header(
                header::CONTENT_TYPE,
                header::HeaderValue::from_str(&mime)
                    .unwrap_or_else(|_| header::HeaderValue::from_static("video/mp4")),
            )
            .header(header::CONTENT_LENGTH, length.to_string())
            .header(header::ACCEPT_RANGES, "bytes")
            .header("X-Cache-Status", cache_status);
        if let Some(cr) = content_range {
            builder = builder.header(header::CONTENT_RANGE, cr);
        }

        if method == Method::HEAD {
            return Ok(builder.body(Body::empty()).unwrap());
        }

        let cache = self.clone();
        let body_stream = async_stream::stream! {
            for piece in pieces {
                match piece {
                    RangePiece::Cached {
                        start: piece_start,
                        end: piece_end,
                        seg: seg_rec,
                    } => {
                        let expected_len = piece_end - piece_start + 1;
                        let sub_start = piece_start - seg_rec.byte_start;
                        let sub_end = piece_end - seg_rec.byte_start;
                        let mut served_from_r2 = false;
                        match cache.s3_get_range(&seg_rec.object_key, sub_start, sub_end).await {
                            Ok(mut r2_stream) => {
                                let mut received = 0u64;
                                let mut stream_ok = true;
                                while let Some(chunk_res) = r2_stream.next().await {
                                    match chunk_res {
                                        Ok(chunk) => {
                                            received += chunk.len() as u64;
                                            yield Ok::<Bytes, std::io::Error>(chunk);
                                        }
                                        Err(e) => {
                                            tracing::warn!(
                                                event = "r2_cache_error",
                                                op = "r2_stream",
                                                media_kind = %rec.media_kind,
                                                media_id = rec.media_id,
                                                segment = seg_rec.segment_index,
                                                detail = %sanitize_error(&e.to_string()),
                                                "r2 stream read interrupted"
                                            );
                                            stream_ok = false;
                                            break;
                                        }
                                    }
                                }
                                if stream_ok && received == expected_len {
                                    let touch_now = now_secs() as i64;
                                    let _ = cache.db.touch_r2_segment(&seg_rec.object_key, touch_now);
                                    if !seg_rec.clip_id.is_empty() {
                                        let _ = cache.db.touch_r2_clip(
                                            &seg_rec.clip_id,
                                            touch_now,
                                            touch_now + cache.cfg.ttl_secs as i64,
                                        );
                                    }
                                    let _ = cache.db.touch_r2_stream(
                                        &rec.cache_token,
                                        touch_now,
                                        touch_now + cache.cfg.ttl_secs as i64,
                                    );
                                    tracing::info!(
                                        event = "r2_cache_hit",
                                        media_kind = %rec.media_kind,
                                        media_id = rec.media_id,
                                        season = rec.season,
                                        episode = rec.episode,
                                        segment = seg_rec.segment_index,
                                        bytes = expected_len,
                                        "r2 cache hit"
                                    );
                                    served_from_r2 = true;
                                } else if received > 0 {
                                    yield Err(std::io::Error::other("truncated r2 segment read"));
                                    return;
                                }
                            }
                            Err(e) => {
                                tracing::warn!(
                                    event = "r2_cache_error",
                                    op = "r2_get_fallback",
                                    media_kind = %rec.media_kind,
                                    media_id = rec.media_id,
                                    segment = seg_rec.segment_index,
                                    detail = %sanitize_error(&e.to_string()),
                                    "r2 get failed, falling back to origin"
                                );
                                if matches!(e, AppError::NotFound) {
                                    let _ = cache.db.delete_r2_segment(&seg_rec.object_key);
                                }
                            }
                        }
                        if !served_from_r2 {
                            match cache.open_origin_stream(&rec, piece_start, piece_end, &origin).await {
                                Ok(mut origin_stream) => {
                                    while let Some(item) = origin_stream.next().await {
                                        match item {
                                            Ok(bytes) => yield Ok::<Bytes, std::io::Error>(bytes),
                                            Err(e) => {
                                                tracing::warn!(
                                                    event = "r2_cache_error",
                                                    op = "origin_stream",
                                                    media_kind = %rec.media_kind,
                                                    media_id = rec.media_id,
                                                    detail = %sanitize_error(&e.to_string()),
                                                    "origin fallback stream interrupted"
                                                );
                                                yield Err(std::io::Error::other("upstream stream error"));
                                                return;
                                            }
                                        }
                                    }
                                }
                                Err(e) => {
                                    tracing::warn!(
                                        event = "r2_cache_error",
                                        op = "origin_open",
                                        media_kind = %rec.media_kind,
                                        media_id = rec.media_id,
                                        detail = %sanitize_error(&e.to_string()),
                                        "origin fallback open failed"
                                    );
                                    yield Err(std::io::Error::other("upstream open error"));
                                    return;
                                }
                            }
                        }
                    }
                    RangePiece::Origin {
                        start: piece_start,
                        end: piece_end,
                    } => {
                        if cache.is_enabled() {
                            tracing::info!(
                                event = "r2_cache_miss",
                                media_kind = %rec.media_kind,
                                media_id = rec.media_id,
                                season = rec.season,
                                episode = rec.episode,
                                start = piece_start,
                                end = piece_end,
                                "r2 cache miss, pass-through origin"
                            );
                            if cache.cfg.fill_on_miss {
                                let first_seg = piece_start / seg_size;
                                let last_seg = piece_end / seg_size;
                                for seg_idx in first_seg..=last_seg {
                                    let _ = cache.spawn_fill_segment(rec.clone(), seg_idx, origin.clone());
                                }
                            }
                        }
                        match cache.open_origin_stream(&rec, piece_start, piece_end, &origin).await {
                            Ok(mut origin_stream) => {
                                while let Some(item) = origin_stream.next().await {
                                    match item {
                                        Ok(bytes) => yield Ok::<Bytes, std::io::Error>(bytes),
                                        Err(e) => {
                                            tracing::warn!(
                                                event = "r2_cache_error",
                                                op = "origin_stream",
                                                media_kind = %rec.media_kind,
                                                media_id = rec.media_id,
                                                detail = %sanitize_error(&e.to_string()),
                                                "origin pass-through interrupted"
                                            );
                                            yield Err(std::io::Error::other("upstream stream error"));
                                            return;
                                        }
                                    }
                                }
                            }
                            Err(e) => {
                                tracing::warn!(
                                    event = "r2_cache_error",
                                    op = "origin_open",
                                    media_kind = %rec.media_kind,
                                    media_id = rec.media_id,
                                    detail = %sanitize_error(&e.to_string()),
                                    "origin pass-through open failed"
                                );
                                yield Err(std::io::Error::other("upstream open error"));
                                return;
                            }
                        }
                    }
                }
            }
        };

        Ok(builder
            .body(Body::from_stream(body_stream))
            .map_err(|e| AppError::Internal(e.to_string()))?)
    }

    async fn probe_external_size(
        &self,
        ext_token: &str,
        origin: &OriginContext,
    ) -> Option<(u64, String)> {
        let ext = origin.ext_streams.get(ext_token).await?;
        let mut req = self.http.head(&ext.url);
        if let Some(ref r) = ext.referer {
            req = req.header(reqwest::header::REFERER, r);
        }
        if let Some(ref o) = ext.origin {
            req = req.header(reqwest::header::ORIGIN, o);
        }
        let resp = req.timeout(Duration::from_secs(10)).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let len = resp
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|&n| n > 0)?;
        let mime = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or(&ext.mime_type)
            .to_string();
        Some((len, mime))
    }

    async fn passthrough_external_unknown(
        &self,
        rec: &R2StreamRecord,
        method: Method,
        range_header: Option<&str>,
        origin: &OriginContext,
    ) -> Result<Response, AppError> {
        let ext = origin
            .ext_streams
            .get(&rec.source_ref)
            .await
            .ok_or(AppError::NotFound)?;
        let mut req = self.http.request(
            if method == Method::HEAD {
                reqwest::Method::HEAD
            } else {
                reqwest::Method::GET
            },
            &ext.url,
        );
        if let Some(ref r) = ext.referer {
            req = req.header(reqwest::header::REFERER, r);
        }
        if let Some(ref o) = ext.origin {
            req = req.header(reqwest::header::ORIGIN, o);
        }
        if let Some(range) = range_header {
            req = req.header(reqwest::header::RANGE, range);
        }
        let upstream = req
            .timeout(Duration::from_secs(45))
            .send()
            .await
            .map_err(|e| {
                AppError::Upstream(format!(
                    "upstream stream error: {}",
                    sanitize_error(&e.to_string())
                ))
            })?;

        if let Some(total) = extract_total_size_from_headers(upstream.headers(), upstream.status())
        {
            let mime = upstream
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or(&rec.mime_type);
            let _ = self.db.update_r2_stream_meta(&rec.cache_key, total, mime);
        }

        let status =
            StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        let mut builder = Response::builder()
            .status(status)
            .header("X-Cache-Status", "BYPASS");
        for h in [
            "content-type",
            "content-length",
            "content-range",
            "accept-ranges",
            "etag",
        ] {
            if let Some(val) = upstream.headers().get(h).and_then(|v| v.to_str().ok()) {
                builder = builder.header(h, val);
            }
        }
        if method == Method::HEAD {
            return Ok(builder.body(Body::empty()).unwrap());
        }
        let stream = upstream
            .bytes_stream()
            .map(|res| res.map_err(|e| std::io::Error::other(sanitize_error(&e.to_string()))));
        Ok(builder
            .body(Body::from_stream(stream))
            .map_err(|e| AppError::Internal(e.to_string()))?)
    }

    async fn fetch_origin_bytes(
        &self,
        rec: &R2StreamRecord,
        start: u64,
        end: u64,
        origin: &OriginContext,
        is_background_fill: bool,
    ) -> Result<Vec<u8>, AppError> {
        let expected = (end - start + 1) as usize;
        let mut out = Vec::with_capacity(expected);
        if rec.source_kind == "telegram" {
            let tg = origin
                .tg
                .clone()
                .ok_or_else(|| AppError::NotImplemented("telegram unavailable".into()))?;
            let _permit = if is_background_fill {
                origin
                    .stream_sem
                    .clone()
                    .try_acquire_owned()
                    .map_err(|_| AppError::Upstream("live stream semaphore busy".into()))?
            } else {
                origin
                    .stream_sem
                    .clone()
                    .acquire_owned()
                    .await
                    .map_err(|_| AppError::Internal("stream semaphore closed".into()))?
            };
            let mut sel = self
                .db
                .get_selection(&rec.source_ref)?
                .ok_or(AppError::NotFound)?;
            if now_secs().saturating_sub(sel.created_at as u64) > 1800 {
                if let Ok(new_file) = refresh_selection(&tg, &self.db, &rec.source_ref).await {
                    sel.file_json = serde_json::to_string(&new_file)
                        .map_err(|e| AppError::Internal(e.to_string()))?;
                }
            }
            let file = load_selection_file(&sel)?;
            let mut s = Box::pin(tg.stream_range(file, start, end));
            while let Some(item) = s.next().await {
                let chunk = item?;
                if out.len() + chunk.len() > expected {
                    return Err(AppError::Upstream(
                        "origin returned more bytes than requested".into(),
                    ));
                }
                out.extend_from_slice(&chunk);
            }
            return Ok(out);
        }

        let ext = origin
            .ext_streams
            .get(&rec.source_ref)
            .await
            .ok_or(AppError::NotFound)?;
        let mut req = self
            .http
            .get(&ext.url)
            .header(reqwest::header::RANGE, format!("bytes={start}-{end}"));
        if let Some(ref r) = ext.referer {
            req = req.header(reqwest::header::REFERER, r);
        }
        if let Some(ref o) = ext.origin {
            req = req.header(reqwest::header::ORIGIN, o);
        }
        let resp = req
            .timeout(Duration::from_millis(self.cfg.request_timeout_ms))
            .send()
            .await
            .map_err(|e| AppError::Upstream(sanitize_error(&e.to_string())))?;
        if !resp.status().is_success() {
            return Err(AppError::Upstream(format!(
                "origin status {}",
                resp.status().as_u16()
            )));
        }
        let status = resp.status();
        let mut s = resp.bytes_stream();
        if status == reqwest::StatusCode::OK && start > 0 {
            // Origin ignored Range header; skip up to `start` bytes safely or reject.
            let mut skipped = 0u64;
            while let Some(chunk) = s.next().await {
                let chunk =
                    chunk.map_err(|e| AppError::Upstream(sanitize_error(&e.to_string())))?;
                let c_len = chunk.len() as u64;
                if skipped + c_len <= start {
                    skipped += c_len;
                    continue;
                }
                let take_from = (start - skipped) as usize;
                skipped += c_len;
                let remaining = expected.saturating_sub(out.len());
                let take_to = (take_from + remaining).min(chunk.len());
                out.extend_from_slice(&chunk[take_from..take_to]);
                if out.len() >= expected {
                    break;
                }
            }
            return Ok(out);
        }
        while let Some(chunk) = s.next().await {
            let chunk = chunk.map_err(|e| AppError::Upstream(sanitize_error(&e.to_string())))?;
            let remaining = expected.saturating_sub(out.len());
            if remaining == 0 {
                break;
            }
            let take = chunk.len().min(remaining);
            out.extend_from_slice(&chunk[..take]);
        }
        Ok(out)
    }

    async fn open_origin_stream(
        &self,
        rec: &R2StreamRecord,
        start: u64,
        end: u64,
        origin: &OriginContext,
    ) -> Result<
        std::pin::Pin<Box<dyn futures::Stream<Item = Result<Bytes, AppError>> + Send>>,
        AppError,
    > {
        if rec.source_kind == "telegram" {
            let tg = origin
                .tg
                .clone()
                .ok_or_else(|| AppError::NotImplemented("telegram unavailable".into()))?;
            let permit = origin
                .stream_sem
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| AppError::Internal("stream semaphore closed".into()))?;
            let mut sel = self
                .db
                .get_selection(&rec.source_ref)?
                .ok_or(AppError::NotFound)?;
            if now_secs().saturating_sub(sel.created_at as u64) > 1800 {
                if let Ok(new_file) = refresh_selection(&tg, &self.db, &rec.source_ref).await {
                    sel.file_json = serde_json::to_string(&new_file)
                        .map_err(|e| AppError::Internal(e.to_string()))?;
                }
            }
            let file = load_selection_file(&sel)?;
            let inner = tg.stream_range(file, start, end);
            let s = async_stream::stream! {
                let _permit = permit;
                let mut pinned = Box::pin(inner);
                while let Some(item) = pinned.next().await {
                    yield item;
                }
            };
            return Ok(Box::pin(s));
        }

        let ext = origin
            .ext_streams
            .get(&rec.source_ref)
            .await
            .ok_or(AppError::NotFound)?;
        let mut req = self
            .http
            .get(&ext.url)
            .header(reqwest::header::RANGE, format!("bytes={start}-{end}"));
        if let Some(ref r) = ext.referer {
            req = req.header(reqwest::header::REFERER, r);
        }
        if let Some(ref o) = ext.origin {
            req = req.header(reqwest::header::ORIGIN, o);
        }
        let resp = req
            .timeout(Duration::from_secs(45))
            .send()
            .await
            .map_err(|e| AppError::Upstream(sanitize_error(&e.to_string())))?;
        if !resp.status().is_success() {
            return Err(AppError::Upstream(format!(
                "origin status {}",
                resp.status().as_u16()
            )));
        }
        let expected = end - start + 1;
        let status = resp.status();
        let mut upstream = resp.bytes_stream();
        let s = async_stream::stream! {
            let mut yielded = 0u64;
            let mut skipped = 0u64;
            while let Some(item) = upstream.next().await {
                match item {
                    Ok(chunk) => {
                        if status == reqwest::StatusCode::OK && start > 0 && skipped < start {
                            let c_len = chunk.len() as u64;
                            if skipped + c_len <= start {
                                skipped += c_len;
                                continue;
                            }
                            let offset = (start - skipped) as usize;
                            skipped += c_len;
                            let remain = (expected - yielded) as usize;
                            let take = (chunk.len() - offset).min(remain);
                            if take > 0 {
                                yielded += take as u64;
                                yield Ok(chunk.slice(offset..offset + take));
                            }
                        } else {
                            let remain = (expected - yielded) as usize;
                            if remain == 0 {
                                break;
                            }
                            let take = chunk.len().min(remain);
                            yielded += take as u64;
                            yield Ok(if take == chunk.len() { chunk } else { chunk.slice(..take) });
                        }
                        if yielded >= expected {
                            break;
                        }
                    }
                    Err(e) => {
                        yield Err(AppError::Upstream(sanitize_error(&e.to_string())));
                        return;
                    }
                }
            }
        };
        Ok(Box::pin(s))
    }

    // --- Private S3-compatible R2 HTTP operations (AWS SigV4) ---

    fn s3_credentials(&self) -> Result<(&str, &str, &str, &str), AppError> {
        let ep = self
            .cfg
            .endpoint
            .as_deref()
            .ok_or_else(|| AppError::NotImplemented("R2_ENDPOINT missing".into()))?;
        let bucket = self
            .cfg
            .bucket
            .as_deref()
            .ok_or_else(|| AppError::NotImplemented("R2_BUCKET missing".into()))?;
        let ak = self
            .cfg
            .access_key_id
            .as_deref()
            .ok_or_else(|| AppError::NotImplemented("R2_ACCESS_KEY_ID missing".into()))?;
        let sk = self
            .cfg
            .secret_access_key
            .as_deref()
            .ok_or_else(|| AppError::NotImplemented("R2_SECRET_ACCESS_KEY missing".into()))?;
        Ok((ep, bucket, ak, sk))
    }

    async fn s3_put_object(
        &self,
        object_key: &str,
        body: &[u8],
        content_type: &str,
    ) -> Result<(), AppError> {
        let (ep, bucket, ak, sk) = self.s3_credentials()?;
        let payload_hash = sha256_hex(body);
        let signed = sigv4_sign_s3(
            "PUT",
            ep,
            bucket,
            object_key,
            &self.cfg.region,
            ak,
            sk,
            &payload_hash,
            now_secs(),
        )?;
        let resp = self
            .http
            .put(&signed.url)
            .header("Host", &signed.host)
            .header("x-amz-date", &signed.amz_date)
            .header("x-amz-content-sha256", &signed.payload_hash)
            .header("Authorization", &signed.authorization)
            .header("Content-Type", content_type)
            .body(body.to_vec())
            .timeout(Duration::from_millis(self.cfg.request_timeout_ms))
            .send()
            .await
            .map_err(|e| {
                AppError::Upstream(format!("r2 put failed: {}", sanitize_error(&e.to_string())))
            })?;
        if !resp.status().is_success() {
            return Err(AppError::Upstream(format!(
                "r2 put status {}",
                resp.status().as_u16()
            )));
        }
        Ok(())
    }

    async fn s3_get_range(
        &self,
        object_key: &str,
        sub_start: u64,
        sub_end: u64,
    ) -> Result<
        std::pin::Pin<Box<dyn futures::Stream<Item = Result<Bytes, AppError>> + Send>>,
        AppError,
    > {
        let (ep, bucket, ak, sk) = self.s3_credentials()?;
        let signed = sigv4_sign_s3(
            "GET",
            ep,
            bucket,
            object_key,
            &self.cfg.region,
            ak,
            sk,
            EMPTY_SHA256,
            now_secs(),
        )?;
        let resp = self
            .http
            .get(&signed.url)
            .header("Host", &signed.host)
            .header("x-amz-date", &signed.amz_date)
            .header("x-amz-content-sha256", &signed.payload_hash)
            .header("Authorization", &signed.authorization)
            .header("Range", format!("bytes={sub_start}-{sub_end}"))
            .timeout(Duration::from_millis(self.cfg.request_timeout_ms))
            .send()
            .await
            .map_err(|e| {
                AppError::Upstream(format!("r2 get failed: {}", sanitize_error(&e.to_string())))
            })?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Err(AppError::NotFound);
        }
        if !resp.status().is_success() {
            return Err(AppError::Upstream(format!(
                "r2 get status {}",
                resp.status().as_u16()
            )));
        }
        let expected = sub_end - sub_start + 1;
        if resp.status() == reqwest::StatusCode::OK && sub_start > 0 {
            return Err(AppError::Upstream("r2 ignored sub-range request".into()));
        }
        let stream = resp
            .bytes_stream()
            .map(move |res| res.map_err(|e| AppError::Upstream(sanitize_error(&e.to_string()))));
        let _ = expected;
        Ok(Box::pin(stream))
    }

    async fn s3_delete_object(&self, object_key: &str) -> Result<(), AppError> {
        let (ep, bucket, ak, sk) = self.s3_credentials()?;
        let signed = sigv4_sign_s3(
            "DELETE",
            ep,
            bucket,
            object_key,
            &self.cfg.region,
            ak,
            sk,
            EMPTY_SHA256,
            now_secs(),
        )?;
        let resp = self
            .http
            .delete(&signed.url)
            .header("Host", &signed.host)
            .header("x-amz-date", &signed.amz_date)
            .header("x-amz-content-sha256", &signed.payload_hash)
            .header("Authorization", &signed.authorization)
            .timeout(Duration::from_millis(self.cfg.request_timeout_ms))
            .send()
            .await
            .map_err(|e| {
                AppError::Upstream(format!(
                    "r2 delete failed: {}",
                    sanitize_error(&e.to_string())
                ))
            })?;
        if resp.status().is_success() || resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(());
        }
        Err(AppError::Upstream(format!(
            "r2 delete status {}",
            resp.status().as_u16()
        )))
    }
}

#[derive(Clone, Debug)]
enum RangePiece {
    Cached {
        start: u64,
        end: u64,
        seg: R2SegmentRecord,
    },
    Origin {
        start: u64,
        end: u64,
    },
}

fn is_byte_range_covered(segs: &[R2SegmentRecord], start: u64, end: u64) -> bool {
    if start > end {
        return false;
    }
    let mut cursor = start;
    for seg in segs {
        if seg.byte_end < cursor {
            continue;
        }
        if seg.byte_start > cursor {
            return false;
        }
        if seg.byte_end >= end {
            return true;
        }
        cursor = seg.byte_end + 1;
    }
    false
}

fn build_range_pieces(start: u64, end: u64, segs: &[R2SegmentRecord]) -> Vec<RangePiece> {
    if start > end {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut cursor = start;
    for seg in segs {
        if seg.byte_end < cursor {
            continue;
        }
        if seg.byte_start > end {
            break;
        }
        if seg.byte_start > cursor {
            out.push(RangePiece::Origin {
                start: cursor,
                end: (seg.byte_start - 1).min(end),
            });
            cursor = seg.byte_start;
        }
        if cursor <= end {
            let piece_end = seg.byte_end.min(end);
            out.push(RangePiece::Cached {
                start: cursor,
                end: piece_end,
                seg: seg.clone(),
            });
            if piece_end >= end || piece_end == u64::MAX {
                cursor = end.saturating_add(1);
                break;
            }
            cursor = piece_end + 1;
        }
    }
    if cursor <= end {
        out.push(RangePiece::Origin { start: cursor, end });
    }
    out
}

pub fn segment_bounds(
    segment_index: u64,
    total_size: u64,
    segment_bytes: u64,
) -> Option<(u64, u64)> {
    if total_size == 0 || segment_bytes == 0 {
        return None;
    }
    let start = segment_index.checked_mul(segment_bytes)?;
    if start >= total_size {
        return None;
    }
    let end = start.saturating_add(segment_bytes - 1).min(total_size - 1);
    Some((start, end))
}

fn select_fill_segments(
    req: &FillRequest,
    total_size: u64,
    segment_bytes: u64,
    total_segments: u64,
) -> Vec<u64> {
    let mut out = Vec::new();
    if let Some(ref list) = req.segments {
        for &s in list.iter().take(MAX_EXPLICIT_FILL_SEGMENTS) {
            if s < total_segments && !out.contains(&s) {
                out.push(s);
            }
        }
        return out;
    }
    if let Some(start_b) = req.start_byte {
        if start_b < total_size {
            let end_b = req
                .end_byte
                .unwrap_or_else(|| start_b.saturating_add(segment_bytes - 1))
                .min(total_size - 1)
                .max(start_b);
            let first = start_b / segment_bytes;
            let last = end_b / segment_bytes;
            for s in first..=last {
                if out.len() >= MAX_EXPLICIT_FILL_SEGMENTS {
                    break;
                }
                out.push(s);
            }
            return out;
        }
    }
    let start_seg = req.segment.unwrap_or(0);
    let count = req.count.unwrap_or(1).clamp(1, MAX_EXPLICIT_FILL_SEGMENTS);
    for offset in 0..count as u64 {
        let idx = start_seg.saturating_add(offset);
        if idx >= total_segments {
            break;
        }
        out.push(idx);
    }
    out
}

fn extract_total_size_from_headers(
    headers: &reqwest::header::HeaderMap,
    status: reqwest::StatusCode,
) -> Option<u64> {
    if status == reqwest::StatusCode::PARTIAL_CONTENT {
        if let Some(cr) = headers
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
        {
            if let Some((_, total_str)) = cr.rsplit_once('/') {
                if let Ok(total) = total_str.trim().parse::<u64>() {
                    if total > 0 {
                        return Some(total);
                    }
                }
            }
        }
    }
    if status == reqwest::StatusCode::OK {
        if let Some(cl) = headers
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
        {
            if let Ok(total) = cl.trim().parse::<u64>() {
                if total > 0 {
                    return Some(total);
                }
            }
        }
    }
    None
}

/// Strips query strings and truncates error text so URLs, tokens, or signed params never appear in logs.
pub fn sanitize_error(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(160));
    let mut in_query = false;
    for ch in raw.chars() {
        if ch == '?' {
            in_query = true;
            out.push_str("?[redacted]");
            continue;
        }
        if in_query {
            if ch.is_whitespace() || ch == '"' || ch == '\'' || ch == ')' {
                in_query = false;
                out.push(ch);
            }
            continue;
        }
        if ch == '\n' || ch == '\r' {
            out.push(' ');
        } else {
            out.push(ch);
        }
        if out.len() >= 160 {
            break;
        }
    }
    out
}

pub fn sha256_hex(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    hex::encode(h.finalize())
}

pub fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    const BLOCK_LEN: usize = 64;
    let mut key_block = [0u8; BLOCK_LEN];
    if key.len() > BLOCK_LEN {
        let mut h = Sha256::new();
        h.update(key);
        let digest = h.finalize();
        key_block[..32].copy_from_slice(&digest);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; BLOCK_LEN];
    let mut opad = [0x5cu8; BLOCK_LEN];
    for i in 0..BLOCK_LEN {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    outer.finalize().into()
}

pub fn unix_to_amz_datetime(ts: u64) -> (String, String) {
    let days = (ts / 86400) as i64;
    let rem = ts % 86400;
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;

    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };

    let date_stamp = format!("{y:04}{m:02}{d:02}");
    let amz_date = format!("{date_stamp}T{hour:02}{min:02}{sec:02}Z");
    (amz_date, date_stamp)
}

fn encode_s3_uri(path: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(path.len() * 2);
    for b in path.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            b'/' if !encode_slash => out.push('/'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

pub struct SigV4Signed {
    pub url: String,
    pub host: String,
    pub amz_date: String,
    pub payload_hash: String,
    pub authorization: String,
}

#[allow(clippy::too_many_arguments)]
pub fn sigv4_sign_s3(
    method: &str,
    endpoint: &str,
    bucket: &str,
    object_key: &str,
    region: &str,
    access_key_id: &str,
    secret_access_key: &str,
    payload_hash: &str,
    now_unix: u64,
) -> Result<SigV4Signed, AppError> {
    let ep_trimmed = endpoint.trim().trim_end_matches('/');
    let without_scheme = ep_trimmed
        .strip_prefix("https://")
        .or_else(|| ep_trimmed.strip_prefix("http://"))
        .ok_or_else(|| AppError::Internal("invalid R2 endpoint scheme".into()))?;
    let (host, base_path) = match without_scheme.split_once('/') {
        Some((h, p)) => (h, format!("/{}", p.trim_matches('/'))),
        None => (without_scheme, String::new()),
    };
    if host.is_empty() {
        return Err(AppError::Internal("empty R2 endpoint host".into()));
    }

    let clean_bucket = bucket.trim_matches('/');
    let clean_key = object_key.trim_start_matches('/');
    let canonical_uri = if base_path.is_empty() || base_path == "/" {
        format!(
            "/{}/{}",
            encode_s3_uri(clean_bucket, true),
            encode_s3_uri(clean_key, false)
        )
    } else {
        format!(
            "{}/{}/{}",
            encode_s3_uri(&base_path, false),
            encode_s3_uri(clean_bucket, true),
            encode_s3_uri(clean_key, false)
        )
    };

    let (amz_date, date_stamp) = unix_to_amz_datetime(now_unix);
    let canonical_headers =
        format!("host:{host}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n");
    let signed_headers = "host;x-amz-content-sha256;x-amz-date";
    let canonical_request = format!(
        "{method}\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    );
    let scope = format!("{date_stamp}/{region}/s3/aws4_request");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );

    let k_date = hmac_sha256(
        format!("AWS4{secret_access_key}").as_bytes(),
        date_stamp.as_bytes(),
    );
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={access_key_id}/{scope}, SignedHeaders={signed_headers}, Signature={signature}"
    );
    let scheme = if ep_trimmed.starts_with("http://") {
        "http"
    } else {
        "https"
    };
    let url = format!("{scheme}://{host}{canonical_uri}");

    Ok(SigV4Signed {
        url,
        host: host.to_string(),
        amz_date,
        payload_hash: payload_hash.to_string(),
        authorization,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    use axum::body::Bytes as AxumBytes;
    use axum::extract::{Path as AxumPath, State as AxumState};
    use axum::routing::{get, put};
    use axum::Router;
    use tokio::net::TcpListener;
    use tokio::sync::RwLock;

    use crate::providers::ExtStream;

    #[derive(Clone, Default)]
    struct MockR2State {
        objects: Arc<RwLock<HashMap<String, Vec<u8>>>>,
        fail_gets: Arc<AtomicBool>,
        fail_puts: Arc<AtomicBool>,
        fail_puts_after: Arc<AtomicUsize>,
        fail_deletes: Arc<AtomicBool>,
        put_count: Arc<AtomicUsize>,
        get_count: Arc<AtomicUsize>,
        delete_count: Arc<AtomicUsize>,
    }

    async fn mock_r2_put(
        AxumState(st): AxumState<MockR2State>,
        AxumPath((bucket, key)): AxumPath<(String, String)>,
        headers: HeaderMap,
        body: AxumBytes,
    ) -> StatusCode {
        let auth = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if !auth.starts_with("AWS4-HMAC-SHA256 Credential=") {
            return StatusCode::FORBIDDEN;
        }
        if st.fail_puts.load(Ordering::Relaxed) {
            return StatusCode::INTERNAL_SERVER_ERROR;
        }
        let limit = st.fail_puts_after.load(Ordering::Relaxed);
        let prev = st.put_count.fetch_add(1, Ordering::Relaxed);
        if limit > 0 && prev >= limit {
            st.put_count.fetch_sub(1, Ordering::Relaxed);
            return StatusCode::INTERNAL_SERVER_ERROR;
        }
        st.objects
            .write()
            .await
            .insert(format!("{bucket}/{key}"), body.to_vec());
        StatusCode::OK
    }

    async fn mock_r2_get(
        AxumState(st): AxumState<MockR2State>,
        AxumPath((bucket, key)): AxumPath<(String, String)>,
        headers: HeaderMap,
    ) -> Response {
        let auth = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if !auth.starts_with("AWS4-HMAC-SHA256 Credential=") {
            return Response::builder()
                .status(StatusCode::FORBIDDEN)
                .body(Body::empty())
                .unwrap();
        }
        if st.fail_gets.load(Ordering::Relaxed) {
            return Response::builder()
                .status(StatusCode::INTERNAL_SERVER_ERROR)
                .body(Body::empty())
                .unwrap();
        }
        st.get_count.fetch_add(1, Ordering::Relaxed);
        let map = st.objects.read().await;
        let Some(data) = map.get(&format!("{bucket}/{key}")) else {
            return Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(Body::empty())
                .unwrap();
        };
        let total = data.len() as u64;
        if let Some(rh) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
            match parse_range(Some(rh), total) {
                RangeParse::Single(r) => {
                    let slice = data[r.start as usize..=r.end as usize].to_vec();
                    return Response::builder()
                        .status(StatusCode::PARTIAL_CONTENT)
                        .header(header::CONTENT_LENGTH, slice.len().to_string())
                        .header(
                            header::CONTENT_RANGE,
                            format!("bytes {}-{}/{}", r.start, r.end, total),
                        )
                        .body(Body::from(slice))
                        .unwrap();
                }
                RangeParse::Unsatisfiable => {
                    return Response::builder()
                        .status(StatusCode::RANGE_NOT_SATISFIABLE)
                        .body(Body::empty())
                        .unwrap();
                }
                RangeParse::None => {}
            }
        }
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_LENGTH, total.to_string())
            .body(Body::from(data.clone()))
            .unwrap()
    }

    async fn mock_r2_delete(
        AxumState(st): AxumState<MockR2State>,
        AxumPath((bucket, key)): AxumPath<(String, String)>,
        headers: HeaderMap,
    ) -> StatusCode {
        let auth = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if !auth.starts_with("AWS4-HMAC-SHA256 Credential=") {
            return StatusCode::FORBIDDEN;
        }
        if st.fail_deletes.load(Ordering::Relaxed) {
            return StatusCode::INTERNAL_SERVER_ERROR;
        }
        st.delete_count.fetch_add(1, Ordering::Relaxed);
        st.objects.write().await.remove(&format!("{bucket}/{key}"));
        StatusCode::NO_CONTENT
    }

    async fn spawn_mock_r2() -> (String, MockR2State) {
        let st = MockR2State::default();
        let app = Router::new()
            .route(
                "/{bucket}/{*key}",
                put(mock_r2_put).get(mock_r2_get).delete(mock_r2_delete),
            )
            .with_state(st.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (format!("http://{addr}"), st)
    }

    #[derive(Clone)]
    struct MockOriginState {
        payload: Arc<Vec<u8>>,
        hits: Arc<AtomicUsize>,
        delay_ms: u64,
    }

    async fn mock_origin_head(AxumState(st): AxumState<MockOriginState>) -> Response {
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "video/mp4")
            .header(header::CONTENT_LENGTH, st.payload.len().to_string())
            .header(header::ACCEPT_RANGES, "bytes")
            .body(Body::empty())
            .unwrap()
    }

    async fn mock_origin_get(
        AxumState(st): AxumState<MockOriginState>,
        headers: HeaderMap,
    ) -> Response {
        st.hits.fetch_add(1, Ordering::Relaxed);
        if st.delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(st.delay_ms)).await;
        }
        let total = st.payload.len() as u64;
        if let Some(rh) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
            match parse_range(Some(rh), total) {
                RangeParse::Single(r) => {
                    let slice = st.payload[r.start as usize..=r.end as usize].to_vec();
                    return Response::builder()
                        .status(StatusCode::PARTIAL_CONTENT)
                        .header(header::CONTENT_TYPE, "video/mp4")
                        .header(header::CONTENT_LENGTH, slice.len().to_string())
                        .header(
                            header::CONTENT_RANGE,
                            format!("bytes {}-{}/{}", r.start, r.end, total),
                        )
                        .body(Body::from(slice))
                        .unwrap();
                }
                RangeParse::Unsatisfiable => {
                    return Response::builder()
                        .status(StatusCode::RANGE_NOT_SATISFIABLE)
                        .body(Body::empty())
                        .unwrap();
                }
                RangeParse::None => {}
            }
        }
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "video/mp4")
            .header(header::CONTENT_LENGTH, total.to_string())
            .body(Body::from((*st.payload).clone()))
            .unwrap()
    }

    async fn spawn_mock_origin(payload: Vec<u8>, delay_ms: u64) -> (String, MockOriginState) {
        let st = MockOriginState {
            payload: Arc::new(payload),
            hits: Arc::new(AtomicUsize::new(0)),
            delay_ms,
        };
        let app = Router::new()
            .route("/video.mp4", get(mock_origin_get).head(mock_origin_head))
            .with_state(st.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (format!("http://{addr}/video.mp4"), st)
    }

    fn temp_db() -> Arc<Db> {
        let dir = std::env::temp_dir().join(format!("fenix_r2_test_{}", new_opaque_token()));
        std::fs::create_dir_all(&dir).unwrap();
        Arc::new(Db::open(&dir.join("test.db")).unwrap())
    }

    fn test_r2_config(
        endpoint: Option<String>,
        soft_limit: u64,
        segment_bytes: u64,
    ) -> R2CacheConfig {
        R2CacheConfig {
            enabled: endpoint.is_some(),
            endpoint,
            bucket: Some("test-bucket".into()),
            region: "auto".into(),
            access_key_id: Some("test_access_key".into()),
            secret_access_key: Some("test_secret_key".into()),
            key_prefix: "v1".into(),
            soft_limit_bytes: soft_limit,
            segment_bytes,
            ttl_secs: 3600,
            max_concurrent_fills: 2,
            fill_on_miss: true,
            request_timeout_ms: 5000,
        }
    }

    #[test]
    fn hmac_and_sigv4_vectors_are_valid() {
        // RFC 4231 Test Case 2
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(
            hex::encode(mac),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        // Epoch + known UTC timestamp
        assert_eq!(
            unix_to_amz_datetime(0),
            ("19700101T000000Z".into(), "19700101".into())
        );
        assert_eq!(
            unix_to_amz_datetime(1369353600),
            ("20130524T000000Z".into(), "20130524".into())
        );

        let signed = sigv4_sign_s3(
            "GET",
            "https://acc123.r2.cloudflarestorage.com",
            "private-video",
            "v1/u/abc/seg_000000.bin",
            "auto",
            "AKIAEXAMPLE",
            "SECRETEXAMPLE",
            EMPTY_SHA256,
            1700000000,
        )
        .unwrap();
        assert_eq!(
            signed.url,
            "https://acc123.r2.cloudflarestorage.com/private-video/v1/u/abc/seg_000000.bin"
        );
        assert!(signed
            .authorization
            .starts_with("AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20231114/auto/s3/aws4_request,"));
    }

    #[test]
    fn multiuser_keys_isolate_users_media_episodes_and_streams() {
        let u_alice = UserScope::from_raw(Some("Alice"));
        let u_bob = UserScope::from_raw(Some("Bob"));
        assert_ne!(u_alice.hash, u_bob.hash);
        assert!(!u_alice.hash.contains("alice"));

        let id_alice_mv = CacheIdentity {
            user: u_alice.clone(),
            media_kind: MediaKind::Movie,
            media_id: 550,
            season: 0,
            episode: 0,
            stream_id: "tg:1001".into(),
        };
        let id_bob_mv = CacheIdentity {
            user: u_bob.clone(),
            media_kind: MediaKind::Movie,
            media_id: 550,
            season: 0,
            episode: 0,
            stream_id: "tg:1001".into(),
        };
        let id_alice_ep1 = CacheIdentity {
            user: u_alice.clone(),
            media_kind: MediaKind::AnimeSeries,
            media_id: 1396,
            season: 1,
            episode: 1,
            stream_id: "ext:abc".into(),
        };
        let id_alice_ep2 = CacheIdentity {
            user: u_alice,
            media_kind: MediaKind::AnimeSeries,
            media_id: 1396,
            season: 1,
            episode: 2,
            stream_id: "ext:abc".into(),
        };

        assert_ne!(id_alice_mv.cache_key(), id_bob_mv.cache_key());
        assert_ne!(
            id_alice_mv.object_key("v1", 0),
            id_bob_mv.object_key("v1", 0)
        );
        assert_ne!(id_alice_ep1.cache_key(), id_alice_ep2.cache_key());
        assert!(id_alice_ep1
            .object_key("v1", 3)
            .contains("/m/anime_series/1396/e/1/1/s/"));
        assert!(id_alice_ep1
            .object_key("v1", 3)
            .ends_with("/seg_000003.bin"));

        // Sanitized error strips query parameters and potential secrets.
        let sanitized =
            sanitize_error("https://example.com/file.mp4?token=secret123&sig=abc failed");
        assert!(!sanitized.contains("secret123"));
        assert!(sanitized.contains("?[redacted]"));
    }

    #[tokio::test]
    async fn range_serving_hits_r2_after_fill_and_supports_subranges() {
        let payload: Vec<u8> = (0..10_000).map(|i| (i % 251) as u8).collect();
        let (origin_url, origin_state) = spawn_mock_origin(payload.clone(), 0).await;
        let (r2_url, r2_state) = spawn_mock_r2().await;

        let db = temp_db();
        let http = Client::new();
        let ext_store = ExtStore::default();
        let ext_token = ext_store
            .insert(ExtStream {
                url: origin_url,
                referer: None,
                origin: None,
                mime_type: "video/mp4".into(),
                is_hls: false,
                created_at: now_secs(),
            })
            .await;

        let cache = R2Cache::new(
            test_r2_config(Some(r2_url), 100_000, 4096),
            db.clone(),
            http,
        );
        let id = CacheIdentity {
            user: UserScope::from_raw(Some("mateus")),
            media_kind: MediaKind::Movie,
            media_id: 550,
            season: 0,
            episode: 0,
            stream_id: format!("ext:{ext_token}"),
        };
        let cache_token = cache
            .register_stream(
                &id,
                StreamSource::External {
                    ext_token: ext_token.clone(),
                },
                &ext_token,
                "video/mp4",
                payload.len() as u64,
            )
            .unwrap();

        let rec = cache
            .resolve_stream_for_user(&cache_token, &UserScope::from_raw(Some("mateus")))
            .unwrap();
        // Another user cannot resolve Alice/Mateus's opaque token.
        assert!(cache
            .resolve_stream_for_user(&cache_token, &UserScope::from_raw(Some("intruder")))
            .is_err());

        let origin_ctx = OriginContext {
            tg: None,
            stream_sem: Arc::new(Semaphore::new(4)),
            ext_streams: ext_store,
        };

        // First request: cache MISS, passes through from origin and fills segment 0 & 1 asynchronously.
        let resp1 = cache
            .serve_stream(
                rec.clone(),
                Method::GET,
                Some("bytes=100-4500"),
                None,
                origin_ctx.clone(),
            )
            .await
            .unwrap();
        assert_eq!(resp1.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(resp1.headers().get("X-Cache-Status").unwrap(), "MISS");
        assert_eq!(
            resp1.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes 100-4500/10000"
        );
        let body1 = axum::body::to_bytes(resp1.into_body(), 100_000)
            .await
            .unwrap();
        assert_eq!(body1.as_ref(), &payload[100..=4500]);

        // Wait briefly for background fills to finish.
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(r2_state.put_count.load(Ordering::Relaxed), 2);
        let hits_before_r2 = origin_state.hits.load(Ordering::Relaxed);

        // Availability should report segments 0 and 1 cached.
        let avail = cache
            .availability(&rec, Some("bytes=100-4500"), None)
            .unwrap();
        assert_eq!(avail.segments, vec![0, 1]);
        assert_eq!(avail.requested_range_cached, Some(true));

        // Second request across segments 0 and 1: served completely from R2 HIT without hitting origin!
        let resp2 = cache
            .serve_stream(rec, Method::GET, Some("bytes=3900-4300"), None, origin_ctx)
            .await
            .unwrap();
        assert_eq!(resp2.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(resp2.headers().get("X-Cache-Status").unwrap(), "HIT");
        let body2 = axum::body::to_bytes(resp2.into_body(), 100_000)
            .await
            .unwrap();
        assert_eq!(body2.as_ref(), &payload[3900..=4300]);
        assert_eq!(origin_state.hits.load(Ordering::Relaxed), hits_before_r2);
        assert!(r2_state.get_count.load(Ordering::Relaxed) >= 2);
    }

    #[tokio::test]
    async fn lru_eviction_keeps_total_below_soft_limit() {
        let payload: Vec<u8> = vec![42u8; 12_000];
        let (origin_url, _) = spawn_mock_origin(payload.clone(), 0).await;
        let (r2_url, r2_state) = spawn_mock_r2().await;

        let db = temp_db();
        let http = Client::new();
        let ext_store = ExtStore::default();
        let ext_token = ext_store
            .insert(ExtStream {
                url: origin_url,
                referer: None,
                origin: None,
                mime_type: "video/mp4".into(),
                is_hls: false,
                created_at: now_secs(),
            })
            .await;

        // Soft limit = 9000 bytes, each clip = 4000 bytes -> at most 2 clips (8000 < 9000) can coexist!
        let cache = R2Cache::new(test_r2_config(Some(r2_url), 9000, 4000), db.clone(), http);
        let origin_ctx = OriginContext {
            tg: None,
            stream_sem: Arc::new(Semaphore::new(4)),
            ext_streams: ext_store,
        };

        let mut recs = Vec::new();
        for media_id in [101i64, 102, 103] {
            let id = CacheIdentity {
                user: UserScope::from_raw(Some("lru_user")),
                media_kind: MediaKind::Series,
                media_id,
                season: 1,
                episode: 3,
                stream_id: format!("ext:lru:{media_id}"),
            };
            let token = cache
                .register_stream(
                    &id,
                    StreamSource::External {
                        ext_token: ext_token.clone(),
                    },
                    &ext_token,
                    "video/mp4",
                    12_000,
                )
                .unwrap();
            recs.push(
                cache
                    .resolve_stream_for_user(&token, &UserScope::from_raw(Some("lru_user")))
                    .unwrap(),
            );
        }

        assert_eq!(
            cache.fill_segment_and_wait(&recs[0], 0, &origin_ctx).await,
            FillOutcome::Filled { bytes: 4000 }
        );
        assert_eq!(
            cache.fill_segment_and_wait(&recs[1], 0, &origin_ctx).await,
            FillOutcome::Filled { bytes: 4000 }
        );

        // Make clip 0 much newer than clip 1 so clip 1 becomes the LRU victim.
        let clip0 = db
            .get_active_r2_clip_by_cache_key(&recs[0].cache_key, now_secs() as i64)
            .unwrap()
            .unwrap();
        let clip1 = db
            .get_active_r2_clip_by_cache_key(&recs[1].cache_key, now_secs() as i64)
            .unwrap()
            .unwrap();
        db.touch_r2_clip(&clip1.clip_id, 100, i64::MAX).unwrap();
        db.touch_r2_clip(&clip0.clip_id, 5000, i64::MAX).unwrap();

        // Filling clip 2 (4000 bytes) would reach 12000 >= 9000, so clip 1 (LRU) must be evicted.
        assert_eq!(
            cache.fill_segment_and_wait(&recs[2], 0, &origin_ctx).await,
            FillOutcome::Filled { bytes: 4000 }
        );

        let total_after = db.r2_total_bytes().unwrap();
        assert!(
            total_after < 9000,
            "total_after {total_after} must be < 9000"
        );
        assert_eq!(total_after, 8000);
        assert!(db
            .get_active_r2_clip_by_cache_key(&recs[0].cache_key, now_secs() as i64)
            .unwrap()
            .is_some());
        assert!(db
            .get_active_r2_clip_by_cache_key(&recs[1].cache_key, now_secs() as i64)
            .unwrap()
            .is_none());
        assert!(db
            .get_active_r2_clip_by_cache_key(&recs[2].cache_key, now_secs() as i64)
            .unwrap()
            .is_some());
        assert_eq!(r2_state.objects.read().await.len(), 2);
        assert!(r2_state.delete_count.load(Ordering::Relaxed) >= 1);
    }

    #[tokio::test]
    async fn concurrency_singleflight_and_oversubscription_prevent_duplication() {
        let payload: Vec<u8> = vec![7u8; 4096];
        let (origin_url, origin_state) = spawn_mock_origin(payload.clone(), 40).await;
        let (r2_url, r2_state) = spawn_mock_r2().await;

        let db = temp_db();
        let http = Client::new();
        let ext_store = ExtStore::default();
        let ext_token = ext_store
            .insert(ExtStream {
                url: origin_url,
                referer: None,
                origin: None,
                mime_type: "video/mp4".into(),
                is_hls: false,
                created_at: now_secs(),
            })
            .await;

        let cache = R2Cache::new(test_r2_config(Some(r2_url), 50_000, 4096), db.clone(), http);
        let id = CacheIdentity {
            user: UserScope::from_raw(Some("conc")),
            media_kind: MediaKind::AnimeMovie,
            media_id: 777,
            season: 0,
            episode: 0,
            stream_id: "ext:conc".into(),
        };
        let token = cache
            .register_stream(
                &id,
                StreamSource::External {
                    ext_token: ext_token.clone(),
                },
                &ext_token,
                "video/mp4",
                4096,
            )
            .unwrap();
        let rec = cache
            .resolve_stream_for_user(&token, &UserScope::from_raw(Some("conc")))
            .unwrap();
        let origin_ctx = OriginContext {
            tg: None,
            stream_sem: Arc::new(Semaphore::new(4)),
            ext_streams: ext_store.clone(),
        };

        // Fire 8 concurrent fills for the exact same segment: only 1 origin download & 1 R2 PUT must occur.
        let mut handles = Vec::new();
        for _ in 0..8 {
            let c = cache.clone();
            let r = rec.clone();
            let o = origin_ctx.clone();
            handles.push(tokio::spawn(async move {
                c.fill_segment_and_wait(&r, 0, &o).await
            }));
        }
        let mut filled = 0;
        for h in handles {
            if matches!(h.await.unwrap(), FillOutcome::Filled { .. }) {
                filled += 1;
            }
        }
        assert_eq!(filled, 1);
        assert_eq!(origin_state.hits.load(Ordering::Relaxed), 1);
        assert_eq!(r2_state.put_count.load(Ordering::Relaxed), 1);

        // Oversubscription check: segment size >= soft_limit_bytes is cleanly blocked.
        let tiny_cache = R2Cache::new(
            test_r2_config(Some("http://127.0.0.1:9".into()), 2000, 4096),
            db,
            Client::new(),
        );
        assert_eq!(
            tiny_cache.fill_segment_and_wait(&rec, 0, &origin_ctx).await,
            FillOutcome::OversubscriptionBlocked
        );
    }

    #[tokio::test]
    async fn fallback_passthrough_succeeds_when_r2_disabled_or_failing() {
        let payload: Vec<u8> = (0..2048).map(|i| (i % 199) as u8).collect();
        let (origin_url, _) = spawn_mock_origin(payload.clone(), 0).await;
        let (r2_url, r2_state) = spawn_mock_r2().await;

        let db = temp_db();
        let http = Client::new();
        let ext_store = ExtStore::default();
        let ext_token = ext_store
            .insert(ExtStream {
                url: origin_url,
                referer: None,
                origin: None,
                mime_type: "video/mp4".into(),
                is_hls: false,
                created_at: now_secs(),
            })
            .await;

        let origin_ctx = OriginContext {
            tg: None,
            stream_sem: Arc::new(Semaphore::new(4)),
            ext_streams: ext_store,
        };

        // Case 1: R2 disabled -> BYPASS pass-through succeeds.
        let disabled_cache = R2Cache::new(
            test_r2_config(None, 9_800_000_000, 1024),
            db.clone(),
            http.clone(),
        );
        let id = CacheIdentity {
            user: UserScope::from_raw(None),
            media_kind: MediaKind::Movie,
            media_id: 10,
            season: 0,
            episode: 0,
            stream_id: "ext:fb".into(),
        };
        let token = disabled_cache
            .register_stream(
                &id,
                StreamSource::External {
                    ext_token: ext_token.clone(),
                },
                &ext_token,
                "video/mp4",
                payload.len() as u64,
            )
            .unwrap();
        let rec = disabled_cache
            .resolve_stream_for_user(&token, &UserScope::from_raw(None))
            .unwrap();
        let resp = disabled_cache
            .serve_stream(
                rec.clone(),
                Method::GET,
                Some("bytes=0-511"),
                None,
                origin_ctx.clone(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(resp.headers().get("X-Cache-Status").unwrap(), "BYPASS");
        let bytes = axum::body::to_bytes(resp.into_body(), 10_000)
            .await
            .unwrap();
        assert_eq!(bytes.as_ref(), &payload[0..=511]);

        // Case 2: R2 metadata says HIT, but R2 returns 500 -> seamless fallback to origin!
        let active_cache =
            R2Cache::new(test_r2_config(Some(r2_url), 50_000, 1024), db.clone(), http);
        assert_eq!(
            active_cache
                .fill_segment_and_wait(&rec, 0, &origin_ctx)
                .await,
            FillOutcome::Filled { bytes: 1024 }
        );
        r2_state.fail_gets.store(true, Ordering::Relaxed);
        let resp_fb = active_cache
            .serve_stream(rec, Method::GET, Some("bytes=0-511"), None, origin_ctx)
            .await
            .unwrap();
        assert_eq!(resp_fb.status(), StatusCode::PARTIAL_CONTENT);
        let bytes_fb = axum::body::to_bytes(resp_fb.into_body(), 10_000)
            .await
            .unwrap();
        assert_eq!(bytes_fb.as_ref(), &payload[0..=511]);
    }

    #[tokio::test]
    async fn expired_segments_miss_and_are_cleaned_up_by_ttl() {
        let payload: Vec<u8> = vec![9u8; 2048];
        let (origin_url, _) = spawn_mock_origin(payload, 0).await;
        let (r2_url, r2_state) = spawn_mock_r2().await;

        let db = temp_db();
        let http = Client::new();
        let ext_store = ExtStore::default();
        let ext_token = ext_store
            .insert(ExtStream {
                url: origin_url,
                referer: None,
                origin: None,
                mime_type: "video/mp4".into(),
                is_hls: false,
                created_at: now_secs(),
            })
            .await;

        let cache = R2Cache::new(test_r2_config(Some(r2_url), 50_000, 1024), db.clone(), http);
        let id = CacheIdentity {
            user: UserScope::from_raw(Some("ttl_user")),
            media_kind: MediaKind::Movie,
            media_id: 22,
            season: 0,
            episode: 0,
            stream_id: "ext:ttl".into(),
        };
        let token = cache
            .register_stream(
                &id,
                StreamSource::External {
                    ext_token: ext_token.clone(),
                },
                &ext_token,
                "video/mp4",
                2048,
            )
            .unwrap();
        let rec = cache
            .resolve_stream_for_user(&token, &UserScope::from_raw(Some("ttl_user")))
            .unwrap();
        let origin_ctx = OriginContext {
            tg: None,
            stream_sem: Arc::new(Semaphore::new(4)),
            ext_streams: ext_store,
        };

        assert_eq!(
            cache.fill_segment_and_wait(&rec, 0, &origin_ctx).await,
            FillOutcome::Filled { bytes: 1024 }
        );
        // Insert an already-expired segment row for segment 1 and verify availability & cleanup ignore/remove it.
        let expired_key = id.object_key("v1", 1);
        db.upsert_r2_segment(&R2SegmentRecord {
            object_key: expired_key.clone(),
            clip_id: String::new(),
            cache_key: rec.cache_key.clone(),
            segment_index: 1,
            byte_start: 1024,
            byte_end: 2047,
            size_bytes: 1024,
            created_at: 100,
            last_accessed: 100,
            expires_at: 200,
        })
        .unwrap();

        let avail = cache.availability(&rec, None, None).unwrap();
        assert_eq!(avail.segments, vec![0]);
        let removed = cache.cleanup_expired().await.unwrap();
        assert_eq!(removed, 1);
        assert!(r2_state.delete_count.load(Ordering::Relaxed) >= 1);
    }

    #[test]
    fn clip_size_uses_duration_total_size_and_estimated_bitrate() {
        assert_eq!(R2CacheConfig::default().soft_limit_bytes, 9_900_000_000);
        assert!(!R2CacheConfig::default().fill_on_miss);

        // Movie A: 1.44 GB over 7200s (~200 KB/s). 12s clip = ~2.4 MB (NOT 24 MB!).
        let plan_low = plan_clip_bytes(300.0, 7200.0, 1_440_000_000, 4_194_304, Some(12.0)).unwrap();
        assert_eq!(plan_low.clip_start_seconds, 300.0);
        assert_eq!(plan_low.clip_end_seconds, 312.0);
        assert_eq!(plan_low.byte_start, 60_000_000);
        assert_eq!(plan_low.total_clip_bytes, 2_400_000);
        assert_eq!(plan_low.chunks.len(), 1);

        // Movie B: 14.4 GB over 7200s (~2 MB/s). 12s clip = ~24 MB -> 6 chunks of <= 4 MiB.
        let plan_high =
            plan_clip_bytes(1800.0, 7200.0, 14_400_000_000, 4_194_304, Some(12.0)).unwrap();
        assert_eq!(plan_high.total_clip_bytes, 24_000_000);
        assert_eq!(plan_high.chunks.len(), 6);

        // Near EOF (< 0.5s left) returns None.
        assert!(plan_clip_bytes(7199.8, 7200.0, 1_440_000_000, 4_194_304, None).is_none());
    }

    #[tokio::test]
    async fn register_stream_reuses_existing_cache_and_clip_replacement_cleans_r2() {
        let payload: Vec<u8> = (0..200_000).map(|i| (i % 211) as u8).collect();
        let (origin_url, _) = spawn_mock_origin(payload.clone(), 0).await;
        let (r2_url, r2_state) = spawn_mock_r2().await;

        let db = temp_db();
        let http = Client::new();
        let ext_store = ExtStore::default();
        let ext_token = ext_store
            .insert(ExtStream {
                url: origin_url,
                referer: None,
                origin: None,
                mime_type: "video/mp4".into(),
                is_hls: false,
                created_at: now_secs(),
            })
            .await;

        let cache = R2Cache::new(
            test_r2_config(Some(r2_url), 9_900_000_000, 65_536),
            db.clone(),
            http,
        );
        let origin_ctx = OriginContext {
            tg: None,
            stream_sem: Arc::new(Semaphore::new(4)),
            ext_streams: ext_store,
        };
        let id = CacheIdentity {
            user: UserScope::from_raw(Some("alice")),
            media_kind: MediaKind::Movie,
            media_id: 550,
            season: 0,
            episode: 0,
            stream_id: "tg:999".into(),
        };

        let token1 = cache
            .register_stream(
                &id,
                StreamSource::External {
                    ext_token: ext_token.clone(),
                },
                &ext_token,
                "video/mp4",
                payload.len() as u64,
            )
            .unwrap();
        let rec1 = cache
            .resolve_stream_for_user(&token1, &UserScope::from_raw(Some("alice")))
            .unwrap();

        // Exit 1 at 10s (out of 100s) -> caches [20_000..43_999] -> 65_536 min bytes -> [20_000..85_535]
        let plan1 = plan_clip_bytes(10.0, 100.0, payload.len() as u64, 65_536, Some(12.0)).unwrap();
        assert_eq!(
            cache.fill_clip_and_wait(&rec1, &plan1, &origin_ctx).await,
            FillOutcome::Filled {
                bytes: plan1.total_clip_bytes
            }
        );
        let objs_after_first: Vec<String> = r2_state.objects.read().await.keys().cloned().collect();
        assert_eq!(objs_after_first.len(), 1);

        // Re-opening the movie calls register_stream again: must reuse token & NOT wipe R2 or SQLite!
        let token2 = cache
            .register_stream(
                &id,
                StreamSource::External {
                    ext_token: ext_token.clone(),
                },
                &ext_token,
                "video/mp4",
                payload.len() as u64,
            )
            .unwrap();
        assert_eq!(token1, token2);
        let avail = cache.availability(&rec1, None, None).unwrap();
        assert_eq!(avail.cached_segments, 1);
        assert_eq!(avail.clip_start_seconds, Some(10.0));

        // Exit 2 at 50s -> replaces old clip in R2 and SQLite (zero orphans!).
        let plan2 = plan_clip_bytes(50.0, 100.0, payload.len() as u64, 65_536, Some(12.0)).unwrap();
        assert_eq!(
            cache.fill_clip_and_wait(&rec1, &plan2, &origin_ctx).await,
            FillOutcome::Filled {
                bytes: plan2.total_clip_bytes
            }
        );
        let objs_after_second: Vec<String> = r2_state.objects.read().await.keys().cloned().collect();
        assert_eq!(objs_after_second.len(), 1);
        assert_ne!(objs_after_first[0], objs_after_second[0]);
        assert!(r2_state.delete_count.load(Ordering::Relaxed) >= 1);

        // Hybrid serve hits R2 for new clip range and passes through origin outside it.
        let hit_range = format!("bytes={}-{}", plan2.byte_start, plan2.byte_start + 1023);
        let hit_resp = cache
            .serve_stream(rec1.clone(), Method::GET, Some(&hit_range), None, origin_ctx.clone())
            .await
            .unwrap();
        assert_eq!(hit_resp.headers().get("X-Cache-Status").unwrap(), "HIT");
        let hit_bytes = axum::body::to_bytes(hit_resp.into_body(), 10_000)
            .await
            .unwrap();
        assert_eq!(
            hit_bytes.as_ref(),
            &payload[plan2.byte_start as usize..(plan2.byte_start + 1024) as usize]
        );

        let miss_resp = cache
            .serve_stream(rec1, Method::GET, Some("bytes=0-1023"), None, origin_ctx)
            .await
            .unwrap();
        assert_eq!(miss_resp.headers().get("X-Cache-Status").unwrap(), "MISS");
    }

    #[tokio::test]
    async fn user_isolation_two_users_same_movie_and_user_first_eviction() {
        let payload: Vec<u8> = (0..300_000).map(|i| (i % 197) as u8).collect();
        let (origin_url, _) = spawn_mock_origin(payload.clone(), 0).await;
        let (r2_url, r2_state) = spawn_mock_r2().await;

        let db = temp_db();
        let http = Client::new();
        let ext_store = ExtStore::default();
        let ext_token = ext_store
            .insert(ExtStream {
                url: origin_url,
                referer: None,
                origin: None,
                mime_type: "video/mp4".into(),
                is_hls: false,
                created_at: now_secs(),
            })
            .await;
        let origin_ctx = OriginContext {
            tg: None,
            stream_sem: Arc::new(Semaphore::new(4)),
            ext_streams: ext_store,
        };

        // Limit = 190_000 bytes: 2 clips of 65_536 fit (131_072), 3rd clip (65_536) hits limit (196_608 >= 190_000)!
        let cache = R2Cache::new(test_r2_config(Some(r2_url), 190_000, 32_768), db.clone(), http);

        let u1 = UserScope::from_raw(Some("user1"));
        let u2 = UserScope::from_raw(Some("user2"));

        let id_u1_m1 = CacheIdentity {
            user: u1.clone(),
            media_kind: MediaKind::Movie,
            media_id: 1,
            season: 0,
            episode: 0,
            stream_id: "tg:m1".into(),
        };
        let id_u1_m2 = CacheIdentity {
            user: u1.clone(),
            media_kind: MediaKind::Movie,
            media_id: 2,
            season: 0,
            episode: 0,
            stream_id: "tg:m2".into(),
        };
        let id_u2_m1 = CacheIdentity {
            user: u2.clone(),
            media_kind: MediaKind::Movie,
            media_id: 1,
            season: 0,
            episode: 0,
            stream_id: "tg:m1".into(),
        };

        let t_u1_m1 = cache
            .register_stream(&id_u1_m1, StreamSource::External { ext_token: ext_token.clone() }, &ext_token, "video/mp4", payload.len() as u64)
            .unwrap();
        let t_u1_m2 = cache
            .register_stream(&id_u1_m2, StreamSource::External { ext_token: ext_token.clone() }, &ext_token, "video/mp4", payload.len() as u64)
            .unwrap();
        let t_u2_m1 = cache
            .register_stream(&id_u2_m1, StreamSource::External { ext_token: ext_token.clone() }, &ext_token, "video/mp4", payload.len() as u64)
            .unwrap();

        let rec_u1_m1 = cache.resolve_stream_for_user(&t_u1_m1, &u1).unwrap();
        let rec_u1_m2 = cache.resolve_stream_for_user(&t_u1_m2, &u1).unwrap();
        let rec_u2_m1 = cache.resolve_stream_for_user(&t_u2_m1, &u2).unwrap();

        // User 2 saves movie 1 at 30m (oldest globally: ts=10).
        let plan_u2 = plan_clip_bytes(1800.0, 3600.0, payload.len() as u64, 32_768, Some(12.0)).unwrap();
        assert!(matches!(cache.fill_clip_and_wait(&rec_u2_m1, &plan_u2, &origin_ctx).await, FillOutcome::Filled { .. }));
        let clip_u2 = db.get_active_r2_clip_by_cache_key(&rec_u2_m1.cache_key, now_secs() as i64).unwrap().unwrap();
        db.touch_r2_clip(&clip_u2.clip_id, 10, i64::MAX).unwrap();

        // User 1 saves movie 1 at 5m (ts=100) — newer than User 2!
        let plan_u1_m1 = plan_clip_bytes(300.0, 3600.0, payload.len() as u64, 32_768, Some(12.0)).unwrap();
        assert!(matches!(cache.fill_clip_and_wait(&rec_u1_m1, &plan_u1_m1, &origin_ctx).await, FillOutcome::Filled { .. }));
        let clip_u1_m1 = db.get_active_r2_clip_by_cache_key(&rec_u1_m1.cache_key, now_secs() as i64).unwrap().unwrap();
        db.touch_r2_clip(&clip_u1_m1.clip_id, 100, i64::MAX).unwrap();

        // User 1 now saves movie 2: budget is full, so eviction MUST remove User 1's clip (ts=100),
        // even though User 2's clip (ts=10) is globally older!
        let plan_u1_m2 = plan_clip_bytes(600.0, 3600.0, payload.len() as u64, 32_768, Some(12.0)).unwrap();
        assert!(matches!(cache.fill_clip_and_wait(&rec_u1_m2, &plan_u1_m2, &origin_ctx).await, FillOutcome::Filled { .. }));

        assert!(db.get_active_r2_clip_by_cache_key(&rec_u2_m1.cache_key, now_secs() as i64).unwrap().is_some());
        assert!(db.get_active_r2_clip_by_cache_key(&rec_u1_m1.cache_key, now_secs() as i64).unwrap().is_none());
        assert!(db.get_active_r2_clip_by_cache_key(&rec_u1_m2.cache_key, now_secs() as i64).unwrap().is_some());
        // Multi-chunk clip (2 x 32_768) was evicted atomically — zero segments remain for clip_u1_m1!
        assert!(db.list_r2_segments_by_clip(&clip_u1_m1.clip_id).unwrap().is_empty());

        // Now User 3 saves movie 3 when User 3 has NO clips -> falls back to global LRU -> evicts User 2's ts=10 clip!
        let u3 = UserScope::from_raw(Some("user3"));
        let id_u3_m3 = CacheIdentity {
            user: u3.clone(),
            media_kind: MediaKind::Movie,
            media_id: 3,
            season: 0,
            episode: 0,
            stream_id: "tg:m3".into(),
        };
        let t_u3_m3 = cache
            .register_stream(&id_u3_m3, StreamSource::External { ext_token: ext_token.clone() }, &ext_token, "video/mp4", payload.len() as u64)
            .unwrap();
        let rec_u3_m3 = cache.resolve_stream_for_user(&t_u3_m3, &u3).unwrap();
        assert!(matches!(cache.fill_clip_and_wait(&rec_u3_m3, &plan_u1_m2, &origin_ctx).await, FillOutcome::Filled { .. }));

        assert!(db.get_active_r2_clip_by_cache_key(&rec_u2_m1.cache_key, now_secs() as i64).unwrap().is_none());
        assert!(db.get_active_r2_clip_by_cache_key(&rec_u1_m2.cache_key, now_secs() as i64).unwrap().is_some());
        assert!(db.get_active_r2_clip_by_cache_key(&rec_u3_m3.cache_key, now_secs() as i64).unwrap().is_some());
        assert!(db.r2_total_bytes().unwrap() < 190_000);
        assert_eq!(r2_state.objects.read().await.len(), 4);
    }

    #[tokio::test]
    async fn concurrent_uploads_and_failure_rollbacks_never_exceed_limit_or_leave_orphans() {
        let payload: Vec<u8> = vec![5u8; 300_000];
        let (origin_url, _) = spawn_mock_origin(payload.clone(), 15).await;
        let (r2_url, r2_state) = spawn_mock_r2().await;

        let db = temp_db();
        let http = Client::new();
        let ext_store = ExtStore::default();
        let ext_token = ext_store
            .insert(ExtStream {
                url: origin_url,
                referer: None,
                origin: None,
                mime_type: "video/mp4".into(),
                is_hls: false,
                created_at: now_secs(),
            })
            .await;
        let origin_ctx = OriginContext {
            tg: None,
            stream_sem: Arc::new(Semaphore::new(8)),
            ext_streams: ext_store,
        };

        // Limit = 140_000, clip = 65_536 (2 chunks of 32_768). Only 2 clips fit (< 140_000)!
        let cache = R2Cache::new(test_r2_config(Some(r2_url), 140_000, 32_768), db.clone(), http);
        let plan = plan_clip_bytes(100.0, 3600.0, payload.len() as u64, 32_768, Some(12.0)).unwrap();

        // 1. Concurrent uploads: 3 different users saving concurrently must never exceed 140_000 bytes.
        let mut handles = Vec::new();
        for idx in 1..=3 {
            let u = UserScope::from_raw(Some(&format!("conc_u_{idx}")));
            let id = CacheIdentity {
                user: u.clone(),
                media_kind: MediaKind::Movie,
                media_id: idx,
                season: 0,
                episode: 0,
                stream_id: "tg:1".into(),
            };
            let t = cache.register_stream(&id, StreamSource::External { ext_token: ext_token.clone() }, &ext_token, "video/mp4", payload.len() as u64).unwrap();
            let rec = cache.resolve_stream_for_user(&t, &u).unwrap();
            let c = cache.clone();
            let p = plan.clone();
            let o = origin_ctx.clone();
            handles.push(tokio::spawn(async move { c.fill_clip_and_wait(&rec, &p, &o).await }));
        }
        for h in handles {
            let _ = h.await.unwrap();
        }
        assert!(db.r2_total_bytes().unwrap() < 140_000);
        assert!(r2_state.objects.read().await.len() <= 4);

        // 2. Two concurrent requests replacing the EXACT same clip -> serialized cleanly, 1 clip left.
        let u_same = UserScope::from_raw(Some("conc_u_1"));
        let id_same = CacheIdentity {
            user: u_same.clone(),
            media_kind: MediaKind::Movie,
            media_id: 1,
            season: 0,
            episode: 0,
            stream_id: "tg:1".into(),
        };
        let t_same = cache.register_stream(&id_same, StreamSource::External { ext_token: ext_token.clone() }, &ext_token, "video/mp4", payload.len() as u64).unwrap();
        let rec_same = cache.resolve_stream_for_user(&t_same, &u_same).unwrap();
        let p_a = plan_clip_bytes(200.0, 3600.0, payload.len() as u64, 32_768, Some(12.0)).unwrap();
        let p_b = plan_clip_bytes(400.0, 3600.0, payload.len() as u64, 32_768, Some(12.0)).unwrap();
        let (r_a, r_b) = tokio::join!(
            cache.fill_clip_and_wait(&rec_same, &p_a, &origin_ctx),
            cache.fill_clip_and_wait(&rec_same, &p_b, &origin_ctx),
        );
        assert!(matches!(r_a, FillOutcome::Filled { .. }));
        assert!(matches!(r_b, FillOutcome::Filled { .. }));
        assert_eq!(db.list_r2_clips_by_cache_key(&rec_same.cache_key).unwrap().len(), 1);

        // 3. Upload failure mid-clip (after 1st chunk succeeds, 2nd fails) -> rolls back 1st chunk from R2!
        let objs_before_fail = r2_state.objects.read().await.len();
        let puts_so_far = r2_state.put_count.load(Ordering::Relaxed);
        r2_state.fail_puts_after.store(puts_so_far + 1, Ordering::Relaxed);
        let u_fail = UserScope::from_raw(Some("fail_user"));
        let id_fail = CacheIdentity {
            user: u_fail.clone(),
            media_kind: MediaKind::Movie,
            media_id: 999,
            season: 0,
            episode: 0,
            stream_id: "tg:fail".into(),
        };
        let t_fail = cache.register_stream(&id_fail, StreamSource::External { ext_token: ext_token.clone() }, &ext_token, "video/mp4", payload.len() as u64).unwrap();
        let rec_fail = cache.resolve_stream_for_user(&t_fail, &u_fail).unwrap();
        assert_eq!(cache.fill_clip_and_wait(&rec_fail, &plan, &origin_ctx).await, FillOutcome::Unavailable);
        r2_state.fail_puts_after.store(0, Ordering::Relaxed);
        assert!(db.list_r2_clips_by_cache_key(&rec_fail.cache_key).unwrap().is_empty());
        // Rolled back chunk 0 from R2 (plus any evicted old clips), so no partial upload orphan exists!
        assert!(r2_state.objects.read().await.len() <= objs_before_fail);
        assert_eq!(cache.budget.lock().await.inflight_bytes, 0);

        // 4. R2 DELETE failure during eviction: SQLite rows are NOT deleted so R2 objects aren't orphaned!
        // First ensure stored bytes require eviction before inserting another 65_536-byte clip (limit = 140_000).
        let u_fill = UserScope::from_raw(Some("pre_delete_fail_user"));
        let id_fill = CacheIdentity {
            user: u_fill.clone(),
            media_kind: MediaKind::Movie,
            media_id: 998,
            season: 0,
            episode: 0,
            stream_id: "tg:fill".into(),
        };
        let t_fill = cache.register_stream(&id_fill, StreamSource::External { ext_token: ext_token.clone() }, &ext_token, "video/mp4", payload.len() as u64).unwrap();
        let rec_fill = cache.resolve_stream_for_user(&t_fill, &u_fill).unwrap();
        assert!(matches!(cache.fill_clip_and_wait(&rec_fill, &plan, &origin_ctx).await, FillOutcome::Filled { .. }));
        assert_eq!(db.r2_total_bytes().unwrap(), 131_072);

        r2_state.fail_deletes.store(true, Ordering::Relaxed);
        let stored_before = db.r2_total_bytes().unwrap();
        let outcome = cache.fill_clip_and_wait(&rec_fail, &plan, &origin_ctx).await;
        assert_eq!(outcome, FillOutcome::Unavailable);
        assert_eq!(db.r2_total_bytes().unwrap(), stored_before);
        r2_state.fail_deletes.store(false, Ordering::Relaxed);
    }
}
