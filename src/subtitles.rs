use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use rand::RngCore;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;

use crate::config::Config;
use crate::providers::url_encode;
use crate::selection::now_secs;

pub const TARGET_LANGUAGES: &str = "pt-BR,pt,en,es,de,fr";
const MAX_SUBTITLE_BYTES: usize = 2 * 1024 * 1024;
const MAX_SEARCH_CACHE_ENTRIES: usize = 512;
const MAX_TRACK_STORE_ENTRIES: usize = 4096;
const MAX_VTT_CACHE_ENTRIES: usize = 256;
const MAX_TRACKS_PER_LANGUAGE: usize = 2;
const MAX_TOTAL_TRACKS: usize = 10;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MediaTarget {
    Movie {
        tmdb_id: i64,
        imdb_id: Option<String>,
        video: Option<String>,
    },
    Episode {
        series_id: i64,
        season: i32,
        episode: i32,
        imdb_id: Option<String>,
        video: Option<String>,
    },
}

#[derive(Clone, Debug, Serialize)]
pub struct SubtitleTrackResponse {
    pub id: String,
    pub language: String,
    pub label: String,
    pub display: String,
    pub format: String,
    pub source: String,
    pub release: String,
    pub hearing_impaired: bool,
    pub ai_translated: bool,
    pub machine_translated: bool,
    pub default: bool,
    pub vtt_url: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct SubtitlesResponse {
    pub status: &'static str,
    pub subtitles: Vec<SubtitleTrackResponse>,
}

#[derive(Clone, Debug)]
struct StoredTrack {
    upstream_vtt_url: String,
    created_at: u64,
}

#[derive(Clone, Debug)]
struct CachedSearch {
    tracks: Vec<SubtitleTrackResponse>,
    status: &'static str,
    cached_at: u64,
    ttl_secs: u64,
}

#[derive(Clone, Debug)]
struct CachedVtt {
    content: String,
    cached_at: u64,
}

#[derive(Clone, Default)]
pub struct SubtitleStore {
    tracks: Arc<RwLock<HashMap<String, StoredTrack>>>,
    search_cache: Arc<RwLock<HashMap<String, CachedSearch>>>,
    vtt_cache: Arc<RwLock<HashMap<String, CachedVtt>>>,
}

impl SubtitleStore {
    async fn register_track(&self, upstream_vtt_url: String) -> String {
        let mut raw = [0u8; 16];
        rand::rng().fill_bytes(&mut raw);
        let token = hex::encode(raw);
        let mut map = self.tracks.write().await;
        if map.len() >= MAX_TRACK_STORE_ENTRIES {
            let cutoff = now_secs().saturating_sub(21600);
            map.retain(|_, v| v.created_at >= cutoff);
            if map.len() >= MAX_TRACK_STORE_ENTRIES {
                let oldest_key = map
                    .iter()
                    .min_by_key(|(_, v)| v.created_at)
                    .map(|(k, _)| k.clone());
                if let Some(k) = oldest_key {
                    map.remove(&k);
                }
            }
        }
        map.insert(
            token.clone(),
            StoredTrack {
                upstream_vtt_url,
                created_at: now_secs(),
            },
        );
        token
    }

    async fn get_track(&self, token: &str) -> Option<StoredTrack> {
        let map = self.tracks.read().await;
        map.get(token).cloned()
    }

    async fn get_cached_search(&self, key: &str) -> Option<SubtitlesResponse> {
        let map = self.search_cache.read().await;
        let entry = map.get(key)?;
        if now_secs().saturating_sub(entry.cached_at) < entry.ttl_secs {
            Some(SubtitlesResponse {
                status: entry.status,
                subtitles: entry.tracks.clone(),
            })
        } else {
            None
        }
    }

    async fn put_cached_search(
        &self,
        key: String,
        status: &'static str,
        tracks: Vec<SubtitleTrackResponse>,
        ttl_secs: u64,
    ) {
        let mut map = self.search_cache.write().await;
        if map.len() >= MAX_SEARCH_CACHE_ENTRIES {
            let now = now_secs();
            map.retain(|_, v| now.saturating_sub(v.cached_at) < v.ttl_secs);
            if map.len() >= MAX_SEARCH_CACHE_ENTRIES {
                let oldest = map
                    .iter()
                    .min_by_key(|(_, v)| v.cached_at)
                    .map(|(k, _)| k.clone());
                if let Some(k) = oldest {
                    map.remove(&k);
                }
            }
        }
        map.insert(
            key,
            CachedSearch {
                tracks,
                status,
                cached_at: now_secs(),
                ttl_secs,
            },
        );
    }

    async fn get_cached_vtt(&self, token: &str, ttl_secs: u64) -> Option<String> {
        let map = self.vtt_cache.read().await;
        let entry = map.get(token)?;
        if now_secs().saturating_sub(entry.cached_at) < ttl_secs {
            Some(entry.content.clone())
        } else {
            None
        }
    }

    async fn put_cached_vtt(&self, token: String, content: String) {
        let mut map = self.vtt_cache.write().await;
        if map.len() >= MAX_VTT_CACHE_ENTRIES {
            let oldest = map
                .iter()
                .min_by_key(|(_, v)| v.cached_at)
                .map(|(k, _)| k.clone());
            if let Some(k) = oldest {
                map.remove(&k);
            }
        }
        map.insert(
            token,
            CachedVtt {
                content,
                cached_at: now_secs(),
            },
        );
    }

    pub async fn cleanup(&self, max_age_secs: u64) -> usize {
        let cutoff = now_secs().saturating_sub(max_age_secs);
        let mut removed = 0;

        let mut tracks = self.tracks.write().await;
        let before = tracks.len();
        tracks.retain(|_, v| v.created_at >= cutoff);
        removed += before.saturating_sub(tracks.len());
        drop(tracks);

        let now = now_secs();
        let mut search = self.search_cache.write().await;
        search.retain(|_, v| now.saturating_sub(v.cached_at) < v.ttl_secs);
        drop(search);

        let mut vtt = self.vtt_cache.write().await;
        vtt.retain(|_, v| v.cached_at >= cutoff);
        removed
    }
}

#[derive(Debug, Deserialize)]
struct WyzieScore {
    #[serde(default)]
    score: Option<f64>,
}

fn null_to_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Debug, Deserialize)]
struct WyzieItem {
    #[serde(default, deserialize_with = "null_to_default")]
    id: String,
    #[serde(default, deserialize_with = "null_to_default")]
    url: String,
    #[serde(default, deserialize_with = "null_to_default")]
    format: String,
    #[serde(default, deserialize_with = "null_to_default")]
    language: String,
    #[serde(default, deserialize_with = "null_to_default")]
    source: String,
    #[serde(default, deserialize_with = "null_to_default")]
    release: String,
    #[serde(default, rename = "fileName", deserialize_with = "null_to_default")]
    file_name: String,
    #[serde(
        default,
        rename = "isHearingImpaired",
        deserialize_with = "null_to_default"
    )]
    is_hearing_impaired: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    ai: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    machine: bool,
    #[serde(
        default,
        rename = "downloadCount",
        deserialize_with = "null_to_default"
    )]
    download_count: u64,
    #[serde(default)]
    rank: Option<WyzieScore>,
    #[serde(default, rename = "match")]
    match_info: Option<WyzieScore>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NormalizedLang {
    pub code: &'static str,
    pub label: &'static str,
    pub priority: u8,
}

/// Normalize Wyzie language tags to our 5 target languages, prioritizing pt-BR then pt.
pub fn normalize_language(raw: &str) -> Option<NormalizedLang> {
    let cleaned = raw.trim().to_ascii_lowercase().replace('_', "-");
    if cleaned.is_empty() {
        return None;
    }
    match cleaned.as_str() {
        "pt-br" | "pb" | "por-br" | "brazilian" | "portuguese-br" => Some(NormalizedLang {
            code: "pt-BR",
            label: "Português (Brasil)",
            priority: 0,
        }),
        "pt" | "pt-pt" | "por" | "portuguese" => Some(NormalizedLang {
            code: "pt",
            label: "Português",
            priority: 1,
        }),
        s if s == "en" || s == "eng" || s == "english" || s.starts_with("en-") => {
            Some(NormalizedLang {
                code: "en",
                label: "Inglês",
                priority: 2,
            })
        }
        s if s == "es" || s == "spa" || s == "ea" || s == "spanish" || s.starts_with("es-") => {
            Some(NormalizedLang {
                code: "es",
                label: "Espanhol",
                priority: 3,
            })
        }
        s if s == "de" || s == "deu" || s == "ger" || s == "german" || s.starts_with("de-") => {
            Some(NormalizedLang {
                code: "de",
                label: "Alemão",
                priority: 4,
            })
        }
        s if s == "fr" || s == "fra" || s == "fre" || s == "french" || s.starts_with("fr-") => {
            Some(NormalizedLang {
                code: "fr",
                label: "Francês",
                priority: 5,
            })
        }
        _ => None,
    }
}

pub fn normalize_imdb_id(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    if let Some(digits) = s.strip_prefix("tt") {
        if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
            return Some(s.to_string());
        }
    }
    None
}

pub fn sanitize_video_hint(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    if s.is_empty() || s.len() > 240 {
        return None;
    }
    let lower = s.to_ascii_lowercase();
    if lower.starts_with("mgeb_") || lower.starts_with("cotonet_") || lower.starts_with("miruro_") {
        return None;
    }
    Some(s.to_string())
}

/// Normalize a Wyzie download URL so it always serves WebVTT (`to=vtt`) over HTTP/HTTPS.
pub fn normalize_wyzie_download_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return None;
    }
    if trimmed
        .bytes()
        .any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
    {
        return None;
    }
    let (base_and_path, fragment) = match trimmed.split_once('#') {
        Some((before, _)) => (before, ()),
        None => (trimmed, ()),
    };
    let _ = fragment;
    match base_and_path.split_once('?') {
        Some((path, query)) => {
            let mut params: Vec<String> = Vec::new();
            let mut has_to = false;
            for pair in query.split('&') {
                if pair.is_empty() {
                    continue;
                }
                let key = pair.split_once('=').map(|(k, _)| k).unwrap_or(pair);
                if key == "to" {
                    if !has_to {
                        params.push("to=vtt".to_string());
                        has_to = true;
                    }
                } else {
                    params.push(pair.to_string());
                }
            }
            if !has_to {
                params.push("to=vtt".to_string());
            }
            Some(format!("{path}?{}", params.join("&")))
        }
        None => Some(format!("{base_and_path}?to=vtt")),
    }
}

fn is_supported_text_format(format: &str) -> bool {
    let f = format.trim().to_ascii_lowercase();
    f.is_empty() || matches!(f.as_str(), "vtt" | "srt" | "ass" | "ssa" | "txt")
}

fn format_priority(format: &str) -> u8 {
    match format.trim().to_ascii_lowercase().as_str() {
        "vtt" => 0,
        "srt" => 1,
        "ass" | "ssa" => 2,
        _ => 3,
    }
}

#[derive(Clone, Debug)]
struct RankedCandidate {
    wyzie_id: String,
    lang: NormalizedLang,
    upstream_vtt_url: String,
    format: String,
    source: String,
    release: String,
    hearing_impaired: bool,
    ai_translated: bool,
    machine_translated: bool,
    match_score: Option<i64>,
    rank_score: i64,
    download_count: u64,
}

fn select_and_rank_candidates(items: Vec<WyzieItem>) -> Vec<RankedCandidate> {
    let mut candidates: Vec<RankedCandidate> = Vec::new();
    for item in items {
        let Some(lang) = normalize_language(&item.language) else {
            continue;
        };
        if !is_supported_text_format(&item.format) {
            continue;
        }
        let Some(upstream_vtt_url) = normalize_wyzie_download_url(&item.url) else {
            continue;
        };
        let release = if !item.release.trim().is_empty() {
            item.release.trim().to_string()
        } else if !item.file_name.trim().is_empty() {
            item.file_name.trim().to_string()
        } else {
            String::new()
        };
        let match_score = item
            .match_info
            .as_ref()
            .and_then(|m| m.score)
            .filter(|s| s.is_finite())
            .map(|s| (s * 100.0).round() as i64);
        let rank_score = item
            .rank
            .as_ref()
            .and_then(|r| r.score)
            .filter(|s| s.is_finite())
            .map(|s| (s * 100.0).round() as i64)
            .unwrap_or(0);
        candidates.push(RankedCandidate {
            wyzie_id: item.id,
            lang,
            upstream_vtt_url,
            format: if item.format.trim().is_empty() {
                "vtt".to_string()
            } else {
                item.format.trim().to_ascii_lowercase()
            },
            source: item.source.trim().to_string(),
            release,
            hearing_impaired: item.is_hearing_impaired,
            ai_translated: item.ai,
            machine_translated: item.machine,
            match_score,
            rank_score,
            download_count: item.download_count,
        });
    }

    candidates.sort_by(|a, b| {
        a.lang
            .priority
            .cmp(&b.lang.priority)
            // Release match score directly reflects cut/FPS/timing sync with the playing file.
            // It must outrank SDH/format/download heuristics so an out-of-sync track never wins.
            .then_with(|| b.match_score.unwrap_or(-1).cmp(&a.match_score.unwrap_or(-1)))
            .then_with(|| {
                (a.ai_translated || a.machine_translated)
                    .cmp(&(b.ai_translated || b.machine_translated))
            })
            .then_with(|| a.hearing_impaired.cmp(&b.hearing_impaired))
            .then_with(|| b.rank_score.cmp(&a.rank_score))
            .then_with(|| format_priority(&a.format).cmp(&format_priority(&b.format)))
            .then_with(|| b.download_count.cmp(&a.download_count))
    });

    let mut seen_ids = HashSet::new();
    let mut seen_urls = HashSet::new();
    let mut per_lang: HashMap<&'static str, usize> = HashMap::new();
    let mut out = Vec::new();

    for c in candidates {
        if out.len() >= MAX_TOTAL_TRACKS {
            break;
        }
        if !c.wyzie_id.is_empty() && !seen_ids.insert(c.wyzie_id.clone()) {
            continue;
        }
        if !seen_urls.insert(c.upstream_vtt_url.clone()) {
            continue;
        }
        let count = per_lang.entry(c.lang.code).or_insert(0);
        if *count >= MAX_TRACKS_PER_LANGUAGE {
            continue;
        }
        *count += 1;
        out.push(c);
    }

    out
}

fn format_track_display(c: &RankedCandidate) -> String {
    let mut parts = vec![c.lang.label.to_string()];
    if c.hearing_impaired {
        parts.push("SDH".to_string());
    }
    if c.ai_translated || c.machine_translated {
        parts.push("Auto".to_string());
    }
    if !c.release.is_empty() {
        let short_release: String = c.release.chars().take(36).collect();
        parts.push(short_release);
    }
    parts.join(" · ")
}

/// Normalize subtitle payload into valid WebVTT, converting SRT cues and fixing
/// non-conforming timestamps. Strips `X-TIMESTAMP-MAP` header lines so standalone
/// `<track>` elements always align to the video's `00:00:00.000` timeline.
pub fn normalize_to_webvtt(raw: &str) -> Option<String> {
    let stripped = raw.strip_prefix('\u{FEFF}').unwrap_or(raw);
    let normalized_newlines = stripped.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed = normalized_newlines.trim();
    if trimmed.is_empty() {
        return None;
    }

    let lines: Vec<&str> = trimmed.lines().collect();
    let has_webvtt_header = lines
        .first()
        .is_some_and(|first| first.trim_start().starts_with("WEBVTT"));

    let mut out = String::with_capacity(trimmed.len() + 16);
    if has_webvtt_header {
        let header = lines[0].trim_end();
        out.push_str(header);
        out.push('\n');
    } else {
        out.push_str("WEBVTT\n\n");
    }

    let start_idx = usize::from(has_webvtt_header);
    let mut in_header_block = has_webvtt_header;

    for idx in start_idx..lines.len() {
        let line = lines[idx];
        let line_trimmed = line.trim();

        if in_header_block {
            if line_trimmed.is_empty() {
                in_header_block = false;
                out.push('\n');
                continue;
            }
            // HLS VTT files carry X-TIMESTAMP-MAP for raw MPEG-TS PTS alignment;
            // on standalone HTML5 <track> elements it shifts cues off the video timeline.
            if line_trimmed
                .to_ascii_uppercase()
                .starts_with("X-TIMESTAMP-MAP")
            {
                continue;
            }
            out.push_str(line.trim_end());
            out.push('\n');
            continue;
        }

        let next_is_timing = lines
            .get(idx + 1)
            .is_some_and(|next| normalize_cue_timing_line(next).is_some());
        if !line_trimmed.is_empty()
            && line_trimmed.bytes().all(|b| b.is_ascii_digit())
            && next_is_timing
        {
            continue;
        }

        if let Some(fixed) = normalize_cue_timing_line(line) {
            out.push_str(&fixed);
        } else {
            out.push_str(line.trim_end());
        }
        out.push('\n');
    }

    Some(out)
}

fn normalize_cue_timing_line(line: &str) -> Option<String> {
    let (left, right) = line.split_once("-->")?;
    let start_ts = normalize_webvtt_timestamp(left.trim())?;
    let mut right_parts = right.trim().split_whitespace();
    let end_raw = right_parts.next()?;
    let end_ts = normalize_webvtt_timestamp(end_raw)?;

    // Preserve valid WebVTT cue settings while dropping invalid legacy SRT coords (X1/X2/Y1/Y2).
    let settings: Vec<&str> = right_parts
        .filter(|tok| {
            let lower = tok.to_ascii_lowercase();
            lower.starts_with("vertical:")
                || lower.starts_with("line:")
                || lower.starts_with("position:")
                || lower.starts_with("size:")
                || lower.starts_with("align:")
                || lower.starts_with("region:")
        })
        .collect();

    if settings.is_empty() {
        Some(format!("{start_ts} --> {end_ts}"))
    } else {
        Some(format!("{start_ts} --> {end_ts} {}", settings.join(" ")))
    }
}

fn normalize_webvtt_timestamp(raw: &str) -> Option<String> {
    let clean = raw.trim();
    if clean.is_empty() {
        return None;
    }
    let (hms_part, frac_part) = match clean.rsplit_once(['.', ',']) {
        Some((main, frac)) => (main, frac),
        None => (clean, "000"),
    };
    if frac_part.is_empty()
        || frac_part.len() > 3
        || !frac_part.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let parts: Vec<&str> = hms_part.split(':').collect();
    if parts.len() != 2 && parts.len() != 3 {
        return None;
    }
    if !parts
        .iter()
        .all(|p| !p.is_empty() && p.len() <= 2 && p.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    let (hours, mins, secs): (u32, u32, u32) = if parts.len() == 3 {
        (
            parts[0].parse().ok()?,
            parts[1].parse().ok()?,
            parts[2].parse().ok()?,
        )
    } else {
        (0, parts[0].parse().ok()?, parts[1].parse().ok()?)
    };
    if mins >= 60 || secs >= 60 {
        return None;
    }
    let millis_str = format!("{frac_part:0<3}");
    Some(format!("{hours:02}:{mins:02}:{secs:02}.{millis_str}"))
}

fn build_search_cache_key(target: &MediaTarget) -> String {
    match target {
        MediaTarget::Movie {
            tmdb_id,
            imdb_id,
            video,
        } => format!(
            "movie:{}:{}:{}",
            tmdb_id,
            imdb_id.as_deref().unwrap_or(""),
            video.as_deref().unwrap_or("")
        ),
        MediaTarget::Episode {
            series_id,
            season,
            episode,
            imdb_id,
            video,
        } => format!(
            "tv:{}:{}:{}:{}:{}",
            series_id,
            season,
            episode,
            imdb_id.as_deref().unwrap_or(""),
            video.as_deref().unwrap_or("")
        ),
    }
}

fn build_wyzie_search_url(
    base_url: &str,
    api_key: &str,
    lookup_id: &str,
    season_ep: Option<(i32, i32)>,
    video: Option<&str>,
) -> String {
    let mut url = format!(
        "{}/search?id={}&language={}&format=srt,vtt&key={}",
        base_url.trim_end_matches('/'),
        url_encode(lookup_id),
        url_encode(TARGET_LANGUAGES),
        url_encode(api_key),
    );
    if let Some((season, episode)) = season_ep {
        url.push_str(&format!("&season={season}&episode={episode}"));
    }
    if let Some(v) = video {
        url.push_str(&format!("&video={}", url_encode(v)));
    }
    url
}

enum WyzieFetchOutcome {
    Found(Vec<WyzieItem>),
    Empty,
    Unavailable,
}

async fn query_wyzie_once(
    http: &Client,
    cfg: &Config,
    api_key: &str,
    lookup_id: &str,
    season_ep: Option<(i32, i32)>,
    video: Option<&str>,
) -> WyzieFetchOutcome {
    let url = build_wyzie_search_url(&cfg.wyzie_base_url, api_key, lookup_id, season_ep, video);
    let timeout = Duration::from_millis(cfg.wyzie_timeout_ms);
    let resp = match http.get(&url).timeout(timeout).send().await {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(
                lookup_id,
                error = %e.without_url(),
                "wyzie search request failed"
            );
            return WyzieFetchOutcome::Unavailable;
        }
    };
    let status = resp.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return WyzieFetchOutcome::Empty;
    }
    if !status.is_success() {
        tracing::warn!(
            lookup_id,
            status = status.as_u16(),
            "wyzie search returned non-success status"
        );
        return WyzieFetchOutcome::Unavailable;
    }
    match resp.json::<Vec<WyzieItem>>().await {
        Ok(items) if items.is_empty() => WyzieFetchOutcome::Empty,
        Ok(items) => WyzieFetchOutcome::Found(items),
        Err(e) => {
            tracing::warn!(
                lookup_id,
                error = %e.without_url(),
                "wyzie search response parse failed"
            );
            WyzieFetchOutcome::Unavailable
        }
    }
}

pub async fn resolve_subtitles(
    http: &Client,
    cfg: &Config,
    store: &SubtitleStore,
    target: MediaTarget,
) -> SubtitlesResponse {
    let Some(ref api_key) = cfg.wyzie_api_key else {
        return SubtitlesResponse {
            status: "disabled",
            subtitles: Vec::new(),
        };
    };

    let cache_key = build_search_cache_key(&target);
    if let Some(cached) = store.get_cached_search(&cache_key).await {
        return cached;
    }

    let (tmdb_id, season_ep, imdb_id, video) = match &target {
        MediaTarget::Movie {
            tmdb_id,
            imdb_id,
            video,
        } => (
            *tmdb_id,
            None,
            normalize_imdb_id(imdb_id.as_deref()),
            sanitize_video_hint(video.as_deref()),
        ),
        MediaTarget::Episode {
            series_id,
            season,
            episode,
            imdb_id,
            video,
        } => (
            *series_id,
            Some((*season, *episode)),
            normalize_imdb_id(imdb_id.as_deref()),
            sanitize_video_hint(video.as_deref()),
        ),
    };

    let primary_id = imdb_id.clone().unwrap_or_else(|| tmdb_id.to_string());

    let mut outcome =
        query_wyzie_once(http, cfg, api_key, &primary_id, season_ep, video.as_deref()).await;

    // If IMDb lookup yielded no subtitles and we also have a numeric TMDB ID, try TMDB ID.
    if matches!(outcome, WyzieFetchOutcome::Empty) && imdb_id.is_some() && tmdb_id > 0 {
        let tmdb_str = tmdb_id.to_string();
        outcome =
            query_wyzie_once(http, cfg, api_key, &tmdb_str, season_ep, video.as_deref()).await;
    }

    match outcome {
        WyzieFetchOutcome::Unavailable => SubtitlesResponse {
            status: "unavailable",
            subtitles: Vec::new(),
        },
        WyzieFetchOutcome::Empty => {
            store
                .put_cached_search(
                    cache_key,
                    "empty",
                    Vec::new(),
                    cfg.wyzie_cache_ttl_secs.min(900),
                )
                .await;
            SubtitlesResponse {
                status: "empty",
                subtitles: Vec::new(),
            }
        }
        WyzieFetchOutcome::Found(items) => {
            let ranked = select_and_rank_candidates(items);
            if ranked.is_empty() {
                store
                    .put_cached_search(
                        cache_key,
                        "empty",
                        Vec::new(),
                        cfg.wyzie_cache_ttl_secs.min(900),
                    )
                    .await;
                return SubtitlesResponse {
                    status: "empty",
                    subtitles: Vec::new(),
                };
            }

            let mut tracks = Vec::with_capacity(ranked.len());
            for (idx, item) in ranked.into_iter().enumerate() {
                let token = store.register_track(item.upstream_vtt_url.clone()).await;
                let is_default = idx == 0 && (item.lang.code == "pt-BR" || item.lang.code == "pt");
                let display = format_track_display(&item);
                tracks.push(SubtitleTrackResponse {
                    id: token.clone(),
                    language: item.lang.code.to_string(),
                    label: item.lang.label.to_string(),
                    display,
                    format: "vtt".to_string(),
                    source: item.source,
                    release: item.release,
                    hearing_impaired: item.hearing_impaired,
                    ai_translated: item.ai_translated,
                    machine_translated: item.machine_translated,
                    default: is_default,
                    vtt_url: format!("/api/subtitles/file/{token}"),
                });
            }

            store
                .put_cached_search(cache_key, "ok", tracks.clone(), cfg.wyzie_cache_ttl_secs)
                .await;
            SubtitlesResponse {
                status: "ok",
                subtitles: tracks,
            }
        }
    }
}

pub async fn fetch_subtitle_vtt(
    http: &Client,
    cfg: &Config,
    store: &SubtitleStore,
    token: &str,
) -> Option<String> {
    if token.len() < 16 || token.len() > 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    if let Some(cached) = store.get_cached_vtt(token, cfg.wyzie_cache_ttl_secs).await {
        return Some(cached);
    }
    let stored = store.get_track(token).await?;
    let timeout = Duration::from_millis(cfg.wyzie_timeout_ms);
    let resp = match http
        .get(&stored.upstream_vtt_url)
        .timeout(timeout)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(error = %e.without_url(), "wyzie subtitle download failed");
            return None;
        }
    };
    if !resp.status().is_success() {
        tracing::warn!(
            status = resp.status().as_u16(),
            "wyzie subtitle download HTTP error"
        );
        return None;
    }
    let bytes = match resp.bytes().await {
        Ok(b) if b.len() <= MAX_SUBTITLE_BYTES => b,
        Ok(_) => {
            tracing::warn!("wyzie subtitle exceeded max size limit");
            return None;
        }
        Err(e) => {
            tracing::warn!(error = %e.without_url(), "wyzie subtitle body read failed");
            return None;
        }
    };
    let text = String::from_utf8_lossy(&bytes);
    let vtt = normalize_to_webvtt(&text)?;
    store.put_cached_vtt(token.to_string(), vtt.clone()).await;
    Some(vtt)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::sha256;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn test_config(base_url: String, api_key: Option<String>) -> Config {
        Config {
            bind: "127.0.0.1:0".parse().unwrap(),
            api_key_hash: sha256(b"0123456789abcdef0123456789abcdef"),
            data_dir: std::path::PathBuf::from("/tmp/fenix-test"),
            db_path: std::path::PathBuf::from("/tmp/fenix-test/db.sqlite"),
            session_db_path: std::path::PathBuf::from("/tmp/fenix-test/session.sqlite"),
            api_id: None,
            api_hash: None,
            bot_username: "test".to_string(),
            stream_token_ttl_secs: 3600,
            catalog_max_bytes: 1024,
            max_concurrent_streams: 2,
            allowed_origins: vec![],
            allowed_ips: vec![],
            wyzie_api_key: api_key,
            wyzie_base_url: base_url,
            wyzie_timeout_ms: 1000,
            wyzie_cache_ttl_secs: 3600,
            r2: Default::default(),
            anime: Default::default(),
            log_capacity: 100,
        }
    }

    #[test]
    fn language_normalization_maps_target_languages_and_prioritizes_pt_br() {
        let pt_br = normalize_language("pt-BR").unwrap();
        assert_eq!(pt_br.code, "pt-BR");
        assert_eq!(pt_br.priority, 0);

        let pt_br_alt = normalize_language("pb").unwrap();
        assert_eq!(pt_br_alt.code, "pt-BR");

        let pt = normalize_language("pt_PT").unwrap();
        assert_eq!(pt.code, "pt");
        assert_eq!(pt.priority, 1);

        assert_eq!(normalize_language("en-US").unwrap().code, "en");
        assert_eq!(normalize_language("es-419").unwrap().code, "es");
        assert_eq!(normalize_language("de-DE").unwrap().code, "de");
        assert_eq!(normalize_language("fr-FR").unwrap().code, "fr");
        assert!(normalize_language("ja").is_none());
        assert!(normalize_language("ru").is_none());
    }

    #[test]
    fn download_url_normalization_forces_to_vtt_and_blocks_unsafe_schemes() {
        let normalized = normalize_wyzie_download_url(
            "https://sub.wyzie.io/c/abc/id/123?format=srt&encoding=UTF-8&tok=xyz",
        )
        .unwrap();
        assert_eq!(
            normalized,
            "https://sub.wyzie.io/c/abc/id/123?format=srt&encoding=UTF-8&tok=xyz&to=vtt"
        );

        let replaced =
            normalize_wyzie_download_url("https://sub.wyzie.io/c/abc/id/123?to=srt&tok=xyz")
                .unwrap();
        assert_eq!(replaced, "https://sub.wyzie.io/c/abc/id/123?to=vtt&tok=xyz");

        assert!(normalize_wyzie_download_url("javascript:alert(1)").is_none());
        assert!(normalize_wyzie_download_url("/relative/path").is_none());
        assert!(normalize_wyzie_download_url("https://sub.wyzie.io/x y").is_none());
    }

    #[test]
    fn webvtt_normalization_preserves_vtt_and_converts_srt() {
        let vtt = normalize_to_webvtt("\u{FEFF}WEBVTT\r\n\r\n00:00:01.000 --> 00:00:02.000\r\nOlá")
            .unwrap();
        assert!(vtt.starts_with("WEBVTT\n\n"));
        assert!(!vtt.contains('\r'));

        let srt = "1\r\n00:00:01,250 --> 00:00:03,500\r\nTeste legenda\r\n\r\n2\r\n00:00:04,000 --> 00:00:05,100\r\nSegunda linha";
        let converted = normalize_to_webvtt(srt).unwrap();
        assert!(converted.starts_with("WEBVTT\n\n"));
        assert!(converted.contains("00:00:01.250 --> 00:00:03.500"));
        assert!(converted.contains("00:00:04.000 --> 00:00:05.100"));
        assert!(!converted.contains("\n1\n"));
        assert!(normalize_to_webvtt("   \r\n ").is_none());

        // Single-digit hours, short ms, missing spaces around -->, and legacy SRT coords.
        let tricky_srt = "1\n0:1:2,5-->0:1:4,25 X1:10 X2:200 Y1:5 Y2:50\nLinha com --> seta\n";
        let fixed_srt = normalize_to_webvtt(tricky_srt).unwrap();
        assert!(fixed_srt.contains("00:01:02.500 --> 00:01:04.250"));
        assert!(!fixed_srt.contains("X1:10"));
        assert!(fixed_srt.contains("Linha com --> seta"));

        // Strip HLS X-TIMESTAMP-MAP offsets and fix commas inside WEBVTT files.
        let offset_vtt = "\u{FEFF}WEBVTT\r\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\r\n\r\n0:00:01,000 --> 00:00:03,000 align:center\r\nOlá\r\n";
        let fixed_vtt = normalize_to_webvtt(offset_vtt).unwrap();
        assert!(fixed_vtt.starts_with("WEBVTT\n\n"));
        assert!(!fixed_vtt.contains("X-TIMESTAMP-MAP"));
        assert!(fixed_vtt.contains("00:00:01.000 --> 00:00:03.000 align:center"));
    }

    #[test]
    fn ranking_prioritizes_release_match_score_over_sdh_and_generic_rank() {
        let items = vec![
            WyzieItem {
                id: "wrong-release".into(),
                url: "https://sub.wyzie.io/c/wrong?tok=a".into(),
                format: "vtt".into(),
                language: "pt-BR".into(),
                source: "charlie".into(),
                release: "Movie.WEBRip".into(),
                file_name: "".into(),
                is_hearing_impaired: false,
                ai: false,
                machine: false,
                download_count: 900,
                rank: Some(WyzieScore { score: Some(95.0) }),
                match_info: None,
            },
            WyzieItem {
                id: "exact-release-sdh".into(),
                url: "https://sub.wyzie.io/c/exact?tok=b".into(),
                format: "srt".into(),
                language: "pt-BR".into(),
                source: "oscar".into(),
                release: "Movie.BluRay.24fps".into(),
                file_name: "".into(),
                is_hearing_impaired: true,
                ai: false,
                machine: false,
                download_count: 50,
                rank: Some(WyzieScore { score: Some(60.0) }),
                match_info: Some(WyzieScore { score: Some(90.0) }),
            },
        ];

        let ranked = select_and_rank_candidates(items);
        assert_eq!(ranked[0].wyzie_id, "exact-release-sdh");
        assert_eq!(ranked[1].wyzie_id, "wrong-release");
    }

    #[test]
    fn wyzie_item_accepts_null_optional_fields() {
        let raw = r#"[{"id":"1","url":"https://sub.wyzie.io/c/1?tok=a","format":"srt","language":"pt-BR","source":"charlie","release":null,"fileName":null,"downloadCount":null,"isHearingImpaired":false,"ai":false,"machine":false}]"#;
        let items: Vec<WyzieItem> = serde_json::from_str(raw).unwrap();
        assert_eq!(items.len(), 1);
        assert!(items[0].release.is_empty());
        assert!(items[0].file_name.is_empty());
        assert_eq!(items[0].download_count, 0);
    }

    #[test]
    fn ranking_prioritizes_pt_br_then_pt_and_non_machine_non_sdh() {
        let items = vec![
            WyzieItem {
                id: "1".into(),
                url: "https://sub.wyzie.io/c/1?tok=a".into(),
                format: "srt".into(),
                language: "en".into(),
                source: "charlie".into(),
                release: "Movie.1080p".into(),
                file_name: "".into(),
                is_hearing_impaired: false,
                ai: false,
                machine: false,
                download_count: 500,
                rank: None,
                match_info: None,
            },
            WyzieItem {
                id: "2".into(),
                url: "https://sub.wyzie.io/c/2?tok=b".into(),
                format: "srt".into(),
                language: "pt".into(),
                source: "charlie".into(),
                release: "Movie.PT".into(),
                file_name: "".into(),
                is_hearing_impaired: false,
                ai: false,
                machine: false,
                download_count: 100,
                rank: None,
                match_info: None,
            },
            WyzieItem {
                id: "3".into(),
                url: "https://sub.wyzie.io/c/3?tok=c".into(),
                format: "srt".into(),
                language: "pt-BR".into(),
                source: "charlie".into(),
                release: "Movie.SDH".into(),
                file_name: "".into(),
                is_hearing_impaired: true,
                ai: false,
                machine: false,
                download_count: 900,
                rank: None,
                match_info: None,
            },
            WyzieItem {
                id: "4".into(),
                url: "https://sub.wyzie.io/c/4?tok=d".into(),
                format: "vtt".into(),
                language: "pt-BR".into(),
                source: "oscar".into(),
                release: "Movie.WEB-DL".into(),
                file_name: "".into(),
                is_hearing_impaired: false,
                ai: false,
                machine: false,
                download_count: 200,
                rank: None,
                match_info: None,
            },
            WyzieItem {
                id: "5".into(),
                url: "https://sub.wyzie.io/c/5?tok=e".into(),
                format: "srt".into(),
                language: "ja".into(),
                source: "charlie".into(),
                release: "".into(),
                file_name: "".into(),
                is_hearing_impaired: false,
                ai: false,
                machine: false,
                download_count: 999,
                rank: None,
                match_info: None,
            },
        ];

        let ranked = select_and_rank_candidates(items);
        assert_eq!(ranked.len(), 4);
        assert_eq!(ranked[0].wyzie_id, "4");
        assert_eq!(ranked[0].lang.code, "pt-BR");
        assert!(!ranked[0].hearing_impaired);
        assert_eq!(ranked[1].wyzie_id, "3");
        assert_eq!(ranked[2].wyzie_id, "2");
        assert_eq!(ranked[3].wyzie_id, "1");
    }

    #[tokio::test]
    async fn resolve_and_proxy_caches_and_hides_wyzie_secrets() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hit_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hit_count_srv = hit_count.clone();

        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let counter = hit_count_srv.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req.lines().next().unwrap_or("");
                    if path.starts_with("GET /search") {
                        counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        let body = serde_json::json!([
                            {
                                "id": "sub1",
                                "language": "en",
                                "display": "English",
                                "format": "srt",
                                "source": "charlie",
                                "release": "Movie.1080p",
                                "isHearingImpaired": false,
                                "url": format!("http://{addr}/c/sub1?format=srt&tok=secret_tok")
                            },
                            {
                                "id": "sub2",
                                "language": "pt-BR",
                                "display": "Portuguese (Brazil)",
                                "format": "srt",
                                "source": "charlie",
                                "release": "Movie.BR.1080p",
                                "isHearingImpaired": false,
                                "url": format!("http://{addr}/c/sub2?format=srt&tok=secret_tok")
                            }
                        ])
                        .to_string();
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = socket.write_all(resp.as_bytes()).await;
                    } else if path.starts_with("GET /c/sub2") {
                        counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        let body = "1\n00:00:01,000 --> 00:00:03,000\nOi mundo\n";
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = socket.write_all(resp.as_bytes()).await;
                    } else {
                        let _ = socket
                            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                            .await;
                    }
                });
            }
        });

        let secret = "wyzie-super-secret-key-do-not-leak".to_string();
        let cfg = test_config(format!("http://{addr}"), Some(secret.clone()));
        let http = Client::new();
        let store = SubtitleStore::default();

        let target = MediaTarget::Movie {
            tmdb_id: 286217,
            imdb_id: Some("tt3659388".into()),
            video: Some("Movie.BR.1080p.mkv".into()),
        };

        let first = resolve_subtitles(&http, &cfg, &store, target.clone()).await;
        assert_eq!(first.status, "ok");
        assert_eq!(first.subtitles.len(), 2);
        assert_eq!(first.subtitles[0].language, "pt-BR");
        assert!(first.subtitles[0].default);
        assert_eq!(first.subtitles[1].language, "en");
        assert!(!first.subtitles[1].default);

        // Verify secrets and raw upstream URLs are never serialized to clients.
        let serialized = serde_json::to_string(&first).unwrap();
        assert!(!serialized.contains(&secret));
        assert!(!serialized.contains("secret_tok"));
        assert!(first.subtitles[0]
            .vtt_url
            .starts_with("/api/subtitles/file/"));

        // Second search must hit in-memory cache (still only 1 /search call).
        let second = resolve_subtitles(&http, &cfg, &store, target).await;
        assert_eq!(second.subtitles.len(), 2);
        assert_eq!(hit_count.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Fetch VTT file once (hits upstream /c/sub2 and converts SRT -> VTT), then cached.
        let token = &first.subtitles[0].id;
        let vtt1 = fetch_subtitle_vtt(&http, &cfg, &store, token)
            .await
            .unwrap();
        assert!(vtt1.starts_with("WEBVTT\n\n"));
        assert!(vtt1.contains("00:00:01.000 --> 00:00:03.000"));
        assert_eq!(hit_count.load(std::sync::atomic::Ordering::SeqCst), 2);

        let vtt2 = fetch_subtitle_vtt(&http, &cfg, &store, token)
            .await
            .unwrap();
        assert_eq!(vtt1, vtt2);
        assert_eq!(hit_count.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn upstream_failure_returns_unavailable_without_blocking() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 512];
                let _ = socket.read(&mut buf).await;
                let _ = socket
                    .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n")
                    .await;
            }
        });

        let cfg = test_config(format!("http://{addr}"), Some("wyzie-test-key".into()));
        let http = Client::new();
        let store = SubtitleStore::default();
        let res = resolve_subtitles(
            &http,
            &cfg,
            &store,
            MediaTarget::Episode {
                series_id: 1396,
                season: 1,
                episode: 1,
                imdb_id: None,
                video: None,
            },
        )
        .await;
        assert_eq!(res.status, "unavailable");
        assert!(res.subtitles.is_empty());
    }
}
