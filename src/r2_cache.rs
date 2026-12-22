use std::collections::HashMap;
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
use crate::db::{Db, R2SegmentRecord, R2StreamRecord};
use crate::error::AppError;
use crate::providers::ExtStore;
use crate::range::{parse_range, RangeParse};
use crate::selection::{load_selection_file, now_secs, refresh_selection};
use crate::telegram::Telegram;

const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const MAX_EXPLICIT_FILL_SEGMENTS: usize = 8;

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

    pub fn from_headers_and_query(headers: &HeaderMap, query_user: Option<&str>) -> Self {
        let from_header = headers
            .get("x-fenix-user")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        Self::from_raw(from_header.or(query_user))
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
}

#[derive(Debug, Deserialize, Default)]
pub struct FillRequest {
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
}

struct BudgetReservation {
    state: Arc<Mutex<BudgetState>>,
    reserved: u64,
}

impl Drop for BudgetReservation {
    fn drop(&mut self) {
        if self.reserved == 0 {
            return;
        }
        let amount = self.reserved;
        if let Ok(mut guard) = self.state.try_lock() {
            guard.inflight_bytes = guard.inflight_bytes.saturating_sub(amount);
        } else {
            let state = self.state.clone();
            tokio::spawn(async move {
                let mut guard = state.lock().await;
                guard.inflight_bytes = guard.inflight_bytes.saturating_sub(amount);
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
    budget: Arc<Mutex<BudgetState>>,
}

impl R2Cache {
    pub fn new(cfg: R2CacheConfig, db: Arc<Db>, http: Client) -> Self {
        let max_fills = cfg.max_concurrent_fills.max(1);
        Self {
            fill_sem: Arc::new(Semaphore::new(max_fills)),
            queue_sem: Arc::new(Semaphore::new(max_fills * 6)),
            inflight: Arc::new(Mutex::new(HashMap::new())),
            budget: Arc::new(Mutex::new(BudgetState::default())),
            cfg,
            db,
            http,
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.cfg.enabled
            && self.cfg.endpoint.is_some()
            && self.cfg.bucket.is_some()
            && self.cfg.access_key_id.is_some()
            && self.cfg.secret_access_key.is_some()
    }

    /// Registers a stream binding in SQLite and returns an opaque `cache_token`.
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
        // Remove any previous cache record for the same user + title so a single
        // active record (and its segments) remains per user.
        let _ = self.db.delete_r2_streams_for_user_media(
            &identity.user.hash,
            identity.media_kind.as_str(),
            identity.media_id,
            identity.season,
            identity.episode,
        );

        let cache_token = new_opaque_token();
        let (source_kind, source_ref) = match source {
            StreamSource::Telegram { selection_token } => ("telegram", selection_token),
            StreamSource::External { ext_token } => ("external", ext_token),
        };
        let rec = R2StreamRecord {
            cache_token: cache_token.clone(),
            stream_token: stream_token.to_string(),
            cache_key: identity.cache_key(),
            user_hash: identity.user.hash.clone(),
            media_kind: identity.media_kind.as_str().to_string(),
            media_id: identity.media_id,
            season: identity.season,
            episode: identity.episode,
            stream_id: identity.stream_id.clone(),
            source_kind: source_kind.to_string(),
            source_ref,
            mime_type: if mime_type.trim().is_empty() {
                "video/mp4".to_string()
            } else {
                mime_type.to_string()
            },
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

    /// Resolves by internal stream token (used by `/stream/{token}` and `/stream/ext/{token}`).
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
        let seg_indices: Vec<u64> = segs.iter().map(|s| s.segment_index).collect();
        let cached_bytes: u64 = segs.iter().map(|s| s.size_bytes).sum();
        let seg_size = self.cfg.segment_bytes;
        let total_segments = if rec.total_size > 0 {
            rec.total_size.div_ceil(seg_size)
        } else {
            0
        };
        let fully_cached = total_segments > 0 && segs.len() as u64 >= total_segments;

        let requested_range_cached = if !self.is_enabled() {
            Some(false)
        } else if let Some(idx) = segment_param {
            Some(seg_indices.binary_search(&idx).is_ok())
        } else if let Some(rh) = range_header {
            if rec.total_size > 0 {
                match parse_range(Some(rh), rec.total_size) {
                    RangeParse::Single(r) => {
                        let first = r.start / seg_size;
                        let last = r.end / seg_size;
                        let all_present =
                            (first..=last).all(|idx| seg_indices.binary_search(&idx).is_ok());
                        Some(all_present)
                    }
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
        })
    }

    /// Queues asynchronous background fill jobs for requested segments or byte ranges.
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
        })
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

    /// Fills a single segment and awaits completion (useful for deterministic tests and sync warmups).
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

        // Re-check DB after acquiring singleflight.
        let now = now_secs() as i64;
        if let Ok(Some(_)) = self.db.get_r2_segment(&rec.cache_key, segment_index, now) {
            return FillOutcome::AlreadyCached;
        }

        // Bound concurrent background uploads to protect VPS RAM.
        let Ok(_fill_permit) = self.fill_sem.clone().acquire_owned().await else {
            return FillOutcome::Unavailable;
        };

        let object_key = stream_object_key(&self.cfg.key_prefix, rec, segment_index);
        let reservation = match self.reserve_and_evict(seg_len, Some(&object_key)).await {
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

        // Download exact segment range from origin.
        let data = match self
            .fetch_origin_bytes(rec, seg_start, seg_end, origin, true)
            .await
        {
            Ok(bytes) if !bytes.is_empty() => bytes,
            Ok(_) => return FillOutcome::Unavailable,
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
            return FillOutcome::Unavailable;
        }

        let ts = now_secs() as i64;
        let seg_rec = R2SegmentRecord {
            object_key: object_key.clone(),
            cache_key: rec.cache_key.clone(),
            segment_index,
            byte_start: seg_start,
            byte_end: seg_end,
            size_bytes: seg_len,
            created_at: ts,
            last_accessed: ts,
            expires_at: ts + self.cfg.ttl_secs as i64,
        };
        if let Err(e) = self.db.upsert_r2_segment(&seg_rec) {
            tracing::warn!(
                event = "r2_cache_error",
                op = "db_upsert_segment",
                detail = %sanitize_error(&e.to_string()),
                "r2 cache metadata write failed"
            );
            let _ = self.s3_delete_object(&object_key).await;
            return FillOutcome::Unavailable;
        }
        drop(reservation);

        // Enforce soft limit post-insert as an extra safety invariant.
        let _ = self.enforce_soft_limit(Some(&object_key)).await;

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

    /// Reserves `needed_bytes` in the in-memory budget after evicting expired and LRU segments
    /// so `stored + inflight + needed < soft_limit_bytes`.
    async fn reserve_and_evict(
        &self,
        needed_bytes: u64,
        exclude_object_key: Option<&str>,
    ) -> Result<Option<BudgetReservation>, AppError> {
        if needed_bytes >= self.cfg.soft_limit_bytes {
            return Ok(None);
        }
        let mut budget = self.budget.lock().await;
        self.evict_until_under_target(&budget, needed_bytes, exclude_object_key)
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
        Ok(Some(BudgetReservation {
            state: self.budget.clone(),
            reserved: needed_bytes,
        }))
    }

    /// Enforces `R2_CACHE_SOFT_LIMIT_BYTES` by evicting expired then LRU segments until total < limit.
    pub async fn enforce_soft_limit(
        &self,
        exclude_object_key: Option<&str>,
    ) -> Result<usize, AppError> {
        let budget = self.budget.lock().await;
        self.evict_until_under_target(&budget, 0, exclude_object_key)
            .await
    }

    /// Periodic cleanup for expired streams and segments.
    pub async fn cleanup_expired(&self) -> Result<usize, AppError> {
        let now = now_secs() as i64;
        let _ = self.db.delete_expired_r2_streams(now)?;
        let budget = self.budget.lock().await;
        let mut evicted = 0usize;
        let mut freed_bytes = 0u64;
        loop {
            let expired = self.db.list_expired_r2_segments(now, 32)?;
            if expired.is_empty() {
                break;
            }
            let mut progressed = false;
            for seg in expired {
                match self.delete_segment_everywhere(&seg.object_key).await {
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
        drop(budget);
        if evicted > 0 {
            let total = self.db.r2_total_bytes().unwrap_or(0);
            tracing::info!(
                event = "r2_cache_eviction",
                reason = "ttl",
                evicted_segments = evicted,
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
        needed_bytes: u64,
        exclude_object_key: Option<&str>,
    ) -> Result<usize, AppError> {
        let now = now_secs() as i64;
        let mut evicted_count = 0usize;
        let mut freed_total = 0u64;

        // Step 1: Purge expired segments first when approaching soft limit.
        loop {
            let stored = self.db.r2_total_bytes()?;
            let projected = stored
                .saturating_add(budget.inflight_bytes)
                .saturating_add(needed_bytes);
            if projected < self.cfg.soft_limit_bytes {
                break;
            }
            let expired = self.db.list_expired_r2_segments(now, 16)?;
            if expired.is_empty() {
                break;
            }
            let mut progressed = false;
            for seg in expired {
                if exclude_object_key == Some(seg.object_key.as_str()) {
                    continue;
                }
                match self.delete_segment_everywhere(&seg.object_key).await {
                    Ok(freed) => {
                        evicted_count += 1;
                        freed_total += freed;
                        progressed = true;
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

        // Step 2: Evict LRU segments until projected < soft_limit_bytes.
        loop {
            let stored = self.db.r2_total_bytes()?;
            let projected = stored
                .saturating_add(budget.inflight_bytes)
                .saturating_add(needed_bytes);
            if projected < self.cfg.soft_limit_bytes {
                break;
            }
            let candidates = self.db.list_lru_r2_segments(16, exclude_object_key)?;
            if candidates.is_empty() {
                break;
            }
            let mut progressed = false;
            for seg in candidates {
                let stored_now = self.db.r2_total_bytes()?;
                if stored_now
                    .saturating_add(budget.inflight_bytes)
                    .saturating_add(needed_bytes)
                    < self.cfg.soft_limit_bytes
                {
                    break;
                }
                match self.delete_segment_everywhere(&seg.object_key).await {
                    Ok(freed) => {
                        evicted_count += 1;
                        freed_total += freed;
                        progressed = true;
                    }
                    Err(e) => {
                        tracing::warn!(
                            event = "r2_cache_error",
                            op = "evict_lru",
                            detail = %sanitize_error(&e.to_string()),
                            "r2 cache lru eviction failed"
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
                evicted_segments = evicted_count,
                freed_bytes = freed_total,
                total_bytes = total_after,
                soft_limit_bytes = self.cfg.soft_limit_bytes,
                "r2 cache lru eviction"
            );
        }
        Ok(evicted_count)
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
        target_url: &str,
        method: Method,
    ) -> Option<Response> {
        if !self.is_enabled() {
            return None;
        }
        let parent = self.resolve_by_stream_token(stream_token).ok().flatten()?;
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
        let Ok(Some(reservation)) = self.reserve_and_evict(len, Some(&object_key)).await else {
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
            return;
        }
        let ts = now_secs() as i64;
        let _ = self.db.upsert_r2_segment(&R2SegmentRecord {
            object_key: object_key.clone(),
            cache_key: seg_cache_key,
            segment_index: 0,
            byte_start: 0,
            byte_end: len - 1,
            size_bytes: len,
            created_at: ts,
            last_accessed: ts,
            expires_at: ts + self.cfg.ttl_secs as i64,
        });
        drop(reservation);
        let _ = self.enforce_soft_limit(Some(&object_key)).await;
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
        let first_seg = start / seg_size;
        let last_seg = end / seg_size;
        let now = now_secs() as i64;

        let cache_status = if !self.is_enabled() {
            "BYPASS"
        } else {
            let mut hits = 0u64;
            let mut count = 0u64;
            for idx in first_seg..=last_seg {
                count += 1;
                if self.db.get_r2_segment(&rec.cache_key, idx, now)?.is_some() {
                    hits += 1;
                }
            }
            if hits == count {
                "HIT"
            } else if hits > 0 {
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
            for seg_idx in first_seg..=last_seg {
                let seg_base = seg_idx * seg_size;
                let seg_max = ((seg_idx + 1) * seg_size - 1).min(total - 1);
                let piece_start = start.max(seg_base);
                let piece_end = end.min(seg_max);
                let expected_len = piece_end - piece_start + 1;

                let mut served_from_r2 = false;
                if cache.is_enabled() {
                    let check_now = now_secs() as i64;
                    if let Ok(Some(seg_rec)) = cache.db.get_r2_segment(&rec.cache_key, seg_idx, check_now) {
                        let sub_start = piece_start - seg_base;
                        let sub_end = piece_end - seg_base;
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
                                                segment = seg_idx,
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
                                        segment = seg_idx,
                                        bytes = expected_len,
                                        "r2 cache hit"
                                    );
                                    served_from_r2 = true;
                                } else if received > 0 {
                                    // Already partially yielded bytes to client; cannot safely restart this piece.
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
                                    segment = seg_idx,
                                    detail = %sanitize_error(&e.to_string()),
                                    "r2 get failed, falling back to origin"
                                );
                                if matches!(e, AppError::NotFound) {
                                    let _ = cache.db.delete_r2_segment(&seg_rec.object_key);
                                }
                            }
                        }
                    } else {
                        tracing::info!(
                            event = "r2_cache_miss",
                            media_kind = %rec.media_kind,
                            media_id = rec.media_id,
                            season = rec.season,
                            episode = rec.episode,
                            segment = seg_idx,
                            "r2 cache miss, pass-through origin"
                        );
                        if cache.cfg.fill_on_miss {
                            let _ = cache.spawn_fill_segment(rec.clone(), seg_idx, origin.clone());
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
                                            segment = seg_idx,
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
                                segment = seg_idx,
                                detail = %sanitize_error(&e.to_string()),
                                "origin pass-through open failed"
                            );
                            yield Err(std::io::Error::other("upstream open error"));
                            return;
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
        st.put_count.fetch_add(1, Ordering::Relaxed);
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

        // Segment = 4000 bytes, Soft limit = 9000 bytes -> at most 2 segments (8000 < 9000) can coexist!
        let cache = R2Cache::new(test_r2_config(Some(r2_url), 9000, 4000), db.clone(), http);
        let id = CacheIdentity {
            user: UserScope::from_raw(Some("lru_user")),
            media_kind: MediaKind::Series,
            media_id: 99,
            season: 1,
            episode: 3,
            stream_id: "ext:lru".into(),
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
        let rec = cache
            .resolve_stream_for_user(&token, &UserScope::from_raw(Some("lru_user")))
            .unwrap();
        let origin_ctx = OriginContext {
            tg: None,
            stream_sem: Arc::new(Semaphore::new(4)),
            ext_streams: ext_store,
        };

        assert_eq!(
            cache.fill_segment_and_wait(&rec, 0, &origin_ctx).await,
            FillOutcome::Filled { bytes: 4000 }
        );
        assert_eq!(
            cache.fill_segment_and_wait(&rec, 1, &origin_ctx).await,
            FillOutcome::Filled { bytes: 4000 }
        );

        // Make segment 0 much newer than segment 1 so segment 1 becomes the LRU victim.
        let seg0 = db
            .get_r2_segment(&rec.cache_key, 0, now_secs() as i64)
            .unwrap()
            .unwrap();
        let seg1 = db
            .get_r2_segment(&rec.cache_key, 1, now_secs() as i64)
            .unwrap()
            .unwrap();
        db.touch_r2_segment(&seg1.object_key, 100).unwrap();
        db.touch_r2_segment(&seg0.object_key, 5000).unwrap();

        // Filling segment 2 (4000 bytes) would reach 12000 >= 9000, so segment 1 (LRU) must be evicted.
        assert_eq!(
            cache.fill_segment_and_wait(&rec, 2, &origin_ctx).await,
            FillOutcome::Filled { bytes: 4000 }
        );

        let total_after = db.r2_total_bytes().unwrap();
        assert!(
            total_after < 9000,
            "total_after {total_after} must be < 9000"
        );
        assert_eq!(total_after, 8000);
        let remaining: Vec<u64> = db
            .list_r2_segments(&rec.cache_key, now_secs() as i64)
            .unwrap()
            .into_iter()
            .map(|s| s.segment_index)
            .collect();
        assert_eq!(remaining, vec![0, 2]);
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
}
