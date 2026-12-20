use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::header;
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use bytes::Bytes;
use futures::StreamExt;
use serde::Deserialize;
use serde_json::json;

use crate::catalog::sync_catalog;
use crate::error::AppError;
use crate::range::{parse_range, RangeParse};
use crate::selection::{
    get_episodes, get_seasons, load_selection_file, next_episodes, refresh_selection,
    resolve_episode_streams, resolve_movie_streams, now_secs,
};
use crate::AppState;

fn require_tg(state: &AppState) -> Result<Arc<crate::telegram::Telegram>, AppError> {
    state.tg.clone().ok_or_else(|| {
        AppError::NotImplemented(
            state
                .tg_error
                .clone()
                .unwrap_or_else(|| "telegram is not available".into()),
        )
    })
}

pub async fn health(State(state): State<AppState>) -> Json<serde_json::Value> {
    let stats = state.db.catalog_stats().ok();
    Json(json!({
        "status": "ok",
        "telegram_ready": state.tg.is_some(),
        "telegram_error": state.tg_error.as_deref(),
        "catalog": stats.map(|s| json!({
            "updated_at": s.updated_at,
            "movies": s.movies,
            "series": s.series,
        })),
    }))
}

pub async fn catalog_sync(State(state): State<AppState>) -> Result<Json<serde_json::Value>, AppError> {
    let tg = require_tg(&state)?;
    let stats = sync_catalog(&tg, &state.db, state.cfg.catalog_max_bytes).await?;
    Ok(Json(json!({
        "updated_at": stats.updated_at,
        "movies": stats.movies,
        "series": stats.series,
    })))
}

pub async fn catalog_get(State(state): State<AppState>) -> Result<Json<serde_json::Value>, AppError> {
    let stats = state.db.catalog_stats()?;
    Ok(Json(json!({
        "updated_at": stats.updated_at,
        "movies": stats.movies,
        "series": stats.series,
    })))
}

#[derive(Deserialize)]
pub struct SearchQuery {
    tmdb_id: i64,
    #[serde(rename = "type")]
    media_type: String,
}

pub async fn search(
    State(state): State<AppState>,
    Query(q): Query<SearchQuery>,
) -> Result<Json<serde_json::Value>, AppError> {
    if q.media_type != "movie" && q.media_type != "series" {
        return Err(AppError::BadRequest("type must be movie or series".into()));
    }
    let rating = state.db.catalog_lookup(&q.media_type, q.tmdb_id)?;
    Ok(Json(json!({
        "tmdb_id": q.tmdb_id,
        "type": q.media_type,
        "available": rating.is_some(),
        "rating": rating,
        "note": "Catalog only has TMDB ids and age ratings. Text search needs TMDB metadata, which the bot protocol does not provide.",
    })))
}

pub async fn movie_streams(
    State(state): State<AppState>,
    Path(tmdb_id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    let tg = require_tg(&state)?;
    if tmdb_id <= 0 {
        return Err(AppError::BadRequest("invalid tmdb_id".into()));
    }
    let streams = resolve_movie_streams(&tg, &state.db, tmdb_id).await?;
    Ok(Json(json!({ "tmdb_id": tmdb_id, "streams": streams })))
}

pub async fn episode_streams(
    State(state): State<AppState>,
    Path((series_id, season, episode)): Path<(i64, i32, i32)>,
) -> Result<Json<serde_json::Value>, AppError> {
    let tg = require_tg(&state)?;
    if series_id <= 0 || season < 0 || episode <= 0 {
        return Err(AppError::BadRequest("invalid series/season/episode".into()));
    }
    let streams = resolve_episode_streams(&tg, &state.db, series_id, season, episode).await?;
    Ok(Json(json!({
        "series_id": series_id,
        "season": season,
        "episode": episode,
        "streams": streams,
    })))
}

pub async fn series_seasons(
    State(state): State<AppState>,
    Path(series_id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    let tg = require_tg(&state)?;
    if series_id <= 0 {
        return Err(AppError::BadRequest("invalid series_id".into()));
    }
    let seasons = get_seasons(&tg, series_id).await?;
    Ok(Json(json!({ "series_id": series_id, "seasons": seasons })))
}

#[derive(Deserialize)]
pub struct PageQuery {
    #[serde(default)]
    offset: u32,
}

pub async fn season_episodes(
    State(state): State<AppState>,
    Path(season_id): Path<i64>,
    Query(q): Query<PageQuery>,
) -> Result<Json<serde_json::Value>, AppError> {
    let tg = require_tg(&state)?;
    if season_id <= 0 || q.offset > 5000 {
        return Err(AppError::BadRequest("invalid season_id or offset".into()));
    }
    let episodes = get_episodes(&tg, season_id, q.offset).await?;
    Ok(Json(json!({
        "season_id": season_id,
        "offset": q.offset,
        "episodes": episodes,
    })))
}

#[derive(Deserialize)]
pub struct NextQuery {
    season: i32,
    episode: i32,
}

pub async fn series_next(
    State(state): State<AppState>,
    Path(series_id): Path<i64>,
    Query(q): Query<NextQuery>,
) -> Result<Json<serde_json::Value>, AppError> {
    let tg = require_tg(&state)?;
    if series_id <= 0 || q.season < 0 || q.episode <= 0 {
        return Err(AppError::BadRequest("invalid series/season/episode".into()));
    }
    let list = next_episodes(&tg, &[(series_id, q.season, q.episode)]).await?;
    Ok(Json(json!({ "series_id": series_id, "results": list })))
}

/// Stream proxy endpoint. The unguessable token stored in SQLite is the capability.
/// Supports GET and HEAD, single Range requests, no transcoding.
pub async fn stream_proxy(
    State(state): State<AppState>,
    Path(token): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    if token.len() < 16 || token.len() > 128 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::NotFound);
    }
    let mut sel = state
        .db
        .get_selection(&token)?
        .ok_or(AppError::NotFound)?;

    // Refresh bot file reference before it expires (bot references are short lived).
    if now_secs().saturating_sub(sel.created_at as u64) > 1800 {
        if let Some(tg) = state.tg.clone() {
            match refresh_selection(&tg, &state.db, &token).await {
                Ok(new_file) => {
                    sel.file_json = serde_json::to_string(&new_file)
                        .map_err(|e| AppError::Internal(e.to_string()))?
                }
                Err(e) => {
                    tracing::warn!("selection refresh failed: {e:?}");
                }
            }
        }
    }

    let file = load_selection_file(&sel)?;
    let total = file.size;
    if total == 0 {
        return Err(AppError::NotFound);
    }

    let range_header = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok());
    let parsed = parse_range(range_header, total);

    let (status, start, end, content_range) = match parsed {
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
    };
    let length = end - start + 1;
    let mime = if file.mime_type.trim().is_empty() {
        "video/mp4".to_string()
    } else {
        file.mime_type.clone()
    };
    let mut builder = Response::builder()
        .status(status)
        .header(
            header::CONTENT_TYPE,
            header::HeaderValue::from_str(&mime).unwrap_or_else(|_| header::HeaderValue::from_static("video/mp4")),
        )
        .header(header::CONTENT_LENGTH, length.to_string())
        .header(header::ACCEPT_RANGES, "bytes");
    if let Some(cr) = content_range {
        builder = builder.header(header::CONTENT_RANGE, cr);
    }

    if method == Method::HEAD {
        return Ok(builder.body(Body::empty()).unwrap());
    }

    let tg = require_tg(&state)?;
    let permit = state
        .stream_sem
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| AppError::Internal("stream semaphore closed".into()))?;
    let stream = tg.stream_range(file, start, end);
    let body_stream = async_stream::stream! {
        let _permit = permit;
        let mut s = Box::pin(stream);
        while let Some(item) = s.next().await {
            match item {
                Ok(bytes) => yield Ok::<Bytes, std::io::Error>(bytes),
                Err(e) => {
                    tracing::warn!("stream interrupted: {e:?}");
                    yield Err(std::io::Error::other("upstream stream error"));
                    break;
                }
            }
        }
    };
    Ok(builder
        .body(Body::from_stream(body_stream))
        .map_err(|e| AppError::Internal(e.to_string()))?)
}

pub async fn not_found() -> impl IntoResponse {
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "error": "not_found", "message": "not found" })),
    )
}
