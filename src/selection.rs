use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::db::{Db, Selection};
use crate::error::AppError;
use crate::providers::{SkipTimes, SubtitleTrack};
use crate::telegram::{FileInfo, InlineItem, InlineKind, Telegram};

/// Query prefixes used by the reference app. Do not invent new ones.
pub const STREAMS_MV: &str = "streams_mv=";
pub const STREAMS_EP: &str = "streams_ep=";
pub const SEASONS_V2: &str = "at2=";
pub const SEASONS_V1: &str = "at=";
pub const EPISODES: &str = "ae=";
pub const SERIES_BATCH: &str = "sb=";

fn ts() -> u64 {
    now_secs() / 30
}

pub fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[derive(Clone, Debug, Serialize)]
pub struct StreamResponse {
    pub token: String,
    pub title: String,
    pub description: String,
    pub quality: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub file_name: String,
    pub playback_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitles_url: Option<String>,
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "is_false")]
    pub is_hls: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub subtitles: Vec<SubtitleTrack>,
    #[serde(rename = "skipTimes", skip_serializing_if = "Option::is_none")]
    pub skip_times: Option<SkipTimes>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_playback_url: Option<String>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Serialize)]
pub struct Season {
    pub id: i64,
    pub season_number: i64,
    pub title: String,
    pub episode_count: usize,
    pub episode_numbers: Vec<i64>,
}

#[derive(Debug, Serialize)]
pub struct Episode {
    pub id: i64,
    pub episode_number: i64,
    pub title: String,
}

#[derive(Debug, Serialize)]
pub struct NextEpisode {
    pub series_id: i64,
    pub next_season: i64,
    pub next_episode: i64,
    pub has_next: bool,
}

fn with_ts(logical_query: &str) -> String {
    format!("{logical_query}&t={}", ts())
}

fn item_file(item: &InlineItem) -> Option<(&FileInfo, String)> {
    if let InlineKind::File(f) = &item.kind {
        Some((f, item.title.clone()))
    } else {
        None
    }
}

/// Movie stream selection: `streams_mv={tmdb}&t={ts}`.
pub async fn resolve_movie_streams(
    tg: &Telegram,
    db: &Db,
    tmdb_id: i64,
) -> Result<Vec<StreamResponse>, AppError> {
    let logical = format!("{STREAMS_MV}{tmdb_id}");
    resolve_streams(tg, db, &logical).await
}

/// Episode stream selection: `streams_ep={series}&s={season}&e={episode}&t={ts}`.
pub async fn resolve_episode_streams(
    tg: &Telegram,
    db: &Db,
    series_id: i64,
    season: i32,
    episode: i32,
) -> Result<Vec<StreamResponse>, AppError> {
    let logical = format!("{STREAMS_EP}{series_id}&s={season}&e={episode}");
    resolve_streams(tg, db, &logical).await
}

async fn resolve_streams(
    tg: &Telegram,
    db: &Db,
    logical: &str,
) -> Result<Vec<StreamResponse>, AppError> {
    let items = tg.inline_query_retry(&with_ts(logical), "", 4).await?;
    let mut out = Vec::new();
    for item in &items {
        let Some((file, title)) = item_file(item) else {
            continue;
        };
        let token = new_token();
        let quality = parse_quality(&item.description)
            .or_else(|| parse_quality(&file.file_name))
            .unwrap_or_default();
        let result_json = serde_json::to_string(&serde_json::json!({
            "title": title,
            "description": item.description,
            "quality": quality,
            "mime_type": file.mime_type,
            "size_bytes": file.size,
            "file_name": file.file_name,
            "file_id": file.id,
        }))
        .unwrap_or_default();
        db.insert_selection(&Selection {
            token: token.clone(),
            created_at: now_secs() as i64,
            query: logical.to_string(),
            file_json: serde_json::to_string(file)
                .map_err(|e| AppError::Internal(e.to_string()))?,
            result_json,
        })?;
        out.push(StreamResponse {
            token: token.clone(),
            title: title.clone(),
            description: item.description.clone(),
            quality,
            mime_type: file.mime_type.clone(),
            size_bytes: file.size,
            file_name: file.file_name.clone(),
            playback_url: format!("/stream/{token}"),
            subtitles_url: None,
            provider: None,
            kind: None,
            is_hls: false,
            subtitles: Vec::new(),
            skip_times: None,
            cache_token: None,
            cache_playback_url: None,
        });
    }
    if out.is_empty() {
        return Err(AppError::NotFound);
    }
    Ok(out)
}

fn new_token() -> String {
    let bytes: [u8; 24] = rand::random();
    hex::encode(bytes)
}

fn parse_quality(text: &str) -> Option<String> {
    if text.trim().is_empty() {
        return None;
    }
    let t = text.to_lowercase();
    let has = |needle: &str| t.contains(needle);
    if has("2160p") || has("4k") || has("uhd") {
        Some("4K".into())
    } else if has("1080p") || has("1080i") || has("fhd") || has("full hd") || has("fullhd") {
        Some("FHD".into())
    } else if has("720p") || has(" hd") || t.starts_with("hd") {
        Some("HD".into())
    } else if has("480p") || has("576p") || has(" sd") || has("dvdrip") {
        Some("SD".into())
    } else {
        None
    }
}

/// Seasons: `at2={series}&t={ts}` with fallback to `at=`.
pub async fn get_seasons(tg: &Telegram, series_id: i64) -> Result<Vec<Season>, AppError> {
    let mut items = tg
        .inline_query_retry(&with_ts(&format!("{SEASONS_V2}{series_id}")), "", 2)
        .await;
    if matches!(&items, Ok(v) if v.is_empty()) || items.is_err() {
        items = tg
            .inline_query_retry(&with_ts(&format!("{SEASONS_V1}{series_id}")), "", 2)
            .await;
    }
    let items = items?;
    Ok(items
        .iter()
        .filter_map(|item| {
            let article = match item.kind {
                InlineKind::Article => true,
                _ => false,
            };
            if !article {
                return None;
            }
            let id = item.id.strip_prefix("fs_")?.parse::<i64>().ok()?;
            let number = item
                .title
                .chars()
                .filter(|c| c.is_ascii_digit())
                .collect::<String>()
                .parse::<i64>()
                .unwrap_or(0);
            let ep_numbers = parse_episode_notation(&item.description);
            let ep_count = if !ep_numbers.is_empty() {
                ep_numbers.len()
            } else {
                item.description
                    .split_whitespace()
                    .next()
                    .and_then(|s| s.parse::<usize>().ok())
                    .unwrap_or(0)
            };
            Some(Season {
                id,
                season_number: number,
                title: item.description.clone(),
                episode_count: ep_count,
                episode_numbers: ep_numbers,
            })
        })
        .collect())
}

/// Episode notation from reference app: e.g. `[1-10]`, `[1-10!3,5]`, `10`.
pub fn parse_episode_notation(desc: &str) -> Vec<i64> {
    let bracket = desc
        .split_once('[')
        .map(|(_, rest)| rest.split_once(']').map(|(b, _)| b).unwrap_or(rest))
        .unwrap_or("")
        .trim();
    if bracket.is_empty() {
        let count = desc
            .split_whitespace()
            .next()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        return if count > 0 {
            (1..=count).collect()
        } else {
            Vec::new()
        };
    }
    let mut parts = bracket.split('!');
    let range_part = parts.next().unwrap_or("").trim();
    let missing_part = parts.next().map(str::trim);
    let mut set = std::collections::BTreeSet::new();
    if let Some((a, b)) = range_part.split_once('-') {
        let start = a.trim().parse::<i64>().unwrap_or(1);
        let end = b.trim().parse::<i64>().unwrap_or(start);
        if start <= end {
            for n in start..=end {
                set.insert(n);
            }
        }
    } else if let Ok(n) = range_part.parse::<i64>() {
        set.insert(n);
    }
    if let Some(missing) = missing_part {
        for item in missing.split(',') {
            let item = item.trim();
            if let Some((a, b)) = item.split_once('-') {
                if let (Ok(a), Ok(b)) = (a.trim().parse::<i64>(), b.trim().parse::<i64>()) {
                    for n in a..=b {
                        set.remove(&n);
                    }
                }
            } else if let Ok(n) = item.parse::<i64>() {
                set.remove(&n);
            }
        }
    }
    if set.is_empty() {
        let count = desc
            .split_whitespace()
            .next()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        return if count > 0 {
            (1..=count).collect()
        } else {
            Vec::new()
        };
    }
    set.into_iter().collect()
}

/// Episodes page: `ae={season_id}&t={ts}` with bot offset. Page size from bot is 50.
pub async fn get_episodes(
    tg: &Telegram,
    season_id: i64,
    offset: u32,
) -> Result<Vec<Episode>, AppError> {
    let items = tg
        .inline_query_retry(
            &with_ts(&format!("{EPISODES}{season_id}")),
            &offset.to_string(),
            2,
        )
        .await?;
    Ok(items
        .iter()
        .filter_map(|item| {
            if !matches!(item.kind, InlineKind::Article) {
                return None;
            }
            let id = item.id.strip_prefix("fe_")?.parse::<i64>().ok()?;
            let (num, title) = match item.title.split_once(". ") {
                Some((n, t)) => (n.trim().parse::<i64>().ok()?, t.trim().to_string()),
                None => (item.title.parse::<i64>().ok()?, String::new()),
            };
            Some(Episode {
                id,
                episode_number: num,
                title,
            })
        })
        .collect())
}

/// Batch next-episode check: `sb={series:season:episode,...}&t={ts}`.
pub async fn next_episodes(
    tg: &Telegram,
    entries: &[(i64, i32, i32)],
) -> Result<Vec<NextEpisode>, AppError> {
    if entries.is_empty() {
        return Ok(Vec::new());
    }
    let payload = entries
        .iter()
        .map(|(s, se, ep)| format!("{s}:{se}:{ep}"))
        .collect::<Vec<_>>()
        .join(",");
    let logical = format!("{SERIES_BATCH}{payload}");
    let items = tg.inline_query_retry(&with_ts(&logical), "", 2).await?;
    Ok(items
        .iter()
        .filter_map(|item| {
            if !matches!(item.kind, InlineKind::Article) {
                return None;
            }
            let series_id = item.id.strip_prefix("sb_")?.parse::<i64>().ok()?;
            if item.description != "none" {
                if let Some((s, e)) = item.description.split_once(':') {
                    let s_num = s.parse::<i64>().ok()?;
                    let e_num = e.parse::<i64>().ok()?;
                    if s_num > 0 && e_num > 0 {
                        return Some(NextEpisode {
                            series_id,
                            next_season: s_num,
                            next_episode: e_num,
                            has_next: true,
                        });
                    }
                }
            }
            Some(NextEpisode {
                series_id,
                next_season: 0,
                next_episode: 0,
                has_next: false,
            })
        })
        .collect())
}

pub fn load_selection_file(sel: &Selection) -> Result<FileInfo, AppError> {
    serde_json::from_str(&sel.file_json)
        .map_err(|_| AppError::Internal("bad selection file".into()))
}

/// Refresh file reference by re-running the same logical query and matching file id.
/// Bot file references expire over time; this avoids re-downloading anything.
pub async fn refresh_selection(tg: &Telegram, db: &Db, token: &str) -> Result<FileInfo, AppError> {
    let sel = db.get_selection(token)?.ok_or(AppError::NotFound)?;
    let old = load_selection_file(&sel)?;
    let items = tg.inline_query_retry(&with_ts(&sel.query), "", 4).await?;
    let found = items.iter().find_map(|item| {
        if let InlineKind::File(f) = &item.kind {
            if f.id == old.id {
                return Some(f.clone());
            }
        }
        None
    });
    let Some(new_file) = found else {
        return Err(AppError::Upstream(
            "file not found when refreshing reference".into(),
        ));
    };
    let mut updated = sel.clone();
    updated.file_json =
        serde_json::to_string(&new_file).map_err(|e| AppError::Internal(e.to_string()))?;
    updated.created_at = now_secs() as i64;
    db.insert_selection(&updated)?;
    Ok(new_file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn episode_notation_range() {
        assert_eq!(parse_episode_notation("[1-5]"), vec![1, 2, 3, 4, 5]);
    }

    #[test]
    fn episode_notation_with_gaps() {
        assert_eq!(parse_episode_notation("[1-6!2,4-5]"), vec![1, 3, 6]);
    }

    #[test]
    fn episode_notation_count() {
        assert_eq!(parse_episode_notation("3"), vec![1, 2, 3]);
    }

    #[test]
    fn quality_parse() {
        assert_eq!(parse_quality("1080p"), Some("FHD".into()));
        assert_eq!(parse_quality("MOVIE 4K"), Some("4K".into()));
        assert_eq!(parse_quality(""), None);
    }
}
