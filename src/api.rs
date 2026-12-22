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
use crate::providers::{
    fetch_aniskip, normalize_vtt, resolve_anime_meta, resolve_anime_streams,
    resolve_external_streams, rewrite_m3u8, url_encode, verify_url_sig,
};
use crate::range::{parse_range, RangeParse};
use crate::selection::{
    get_episodes, get_seasons, load_selection_file, next_episodes, now_secs, refresh_selection,
    resolve_episode_streams, resolve_movie_streams, StreamResponse,
};
use crate::subtitles::{
    fetch_subtitle_vtt, normalize_imdb_id, resolve_subtitles, sanitize_video_hint, MediaTarget,
    SubtitlesResponse,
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

#[derive(Deserialize, Default)]
pub struct StreamQuery {
    #[serde(default)]
    anime: Option<u8>,
    #[serde(default)]
    imdb_id: Option<String>,
    #[serde(default)]
    title: Option<String>,
}

fn build_subtitles_query(imdb_id: Option<&str>, file_name: &str) -> String {
    let mut params = Vec::new();
    if let Some(imdb) = normalize_imdb_id(imdb_id) {
        params.push(format!("imdb_id={}", url_encode(&imdb)));
    }
    if let Some(video) = sanitize_video_hint(Some(file_name)) {
        params.push(format!("video={}", url_encode(&video)));
    }
    if params.is_empty() {
        String::new()
    } else {
        format!("?{}", params.join("&"))
    }
}

fn attach_movie_subtitles_url(streams: &mut [StreamResponse], tmdb_id: i64, imdb_id: Option<&str>) {
    for s in streams {
        let query = build_subtitles_query(imdb_id, &s.file_name);
        s.subtitles_url = Some(format!("/api/movies/{tmdb_id}/subtitles{query}"));
    }
}

fn attach_episode_subtitles_url(
    streams: &mut [StreamResponse],
    series_id: i64,
    season: i32,
    episode: i32,
    imdb_id: Option<&str>,
) {
    for s in streams {
        let query = build_subtitles_query(imdb_id, &s.file_name);
        s.subtitles_url = Some(format!(
            "/api/series/{series_id}/subtitles/{season}/{episode}{query}"
        ));
    }
}

pub async fn movie_streams(
    State(state): State<AppState>,
    Path(tmdb_id): Path<i64>,
    Query(q): Query<StreamQuery>,
) -> Result<Json<serde_json::Value>, AppError> {
    if tmdb_id <= 0 {
        return Err(AppError::BadRequest("invalid tmdb_id".into()));
    }
    if q.anime == Some(1) {
        let result = resolve_anime_streams(
            &state.http,
            &state.ext_streams,
            &state.cfg.anime,
            &state.logs,
            tmdb_id,
            q.title.as_deref(),
            q.imdb_id.as_deref(),
            None,
            1,
        )
        .await;
        return Ok(Json(json!({
            "tmdb_id": tmdb_id,
            "provider": "anime",
            "providerUsed": result.provider_used,
            "streamUrl": result.stream_url,
            "type": result.media_type,
            "subtitles": result.subtitles,
            "skipTimes": result.skip_times,
            "malId": result.mal_id,
            "streams": result.streams,
        })));
    }

    let fenix_result = match state.tg.clone() {
        Some(tg) => resolve_movie_streams(&tg, &state.db, tmdb_id).await,
        None => Err(AppError::NotImplemented("telegram unavailable".into())),
    };
    match fenix_result {
        Ok(mut streams) if !streams.is_empty() => {
            attach_movie_subtitles_url(&mut streams, tmdb_id, q.imdb_id.as_deref());
            Ok(Json(json!({ "tmdb_id": tmdb_id, "provider": "fenix", "streams": streams })))
        }
        err_or_empty => {
            if let Err(ref e) = err_or_empty {
                tracing::warn!(tmdb_id, "fenix movie failed, trying fallback providers: {e:?}");
            }
            let mut fallback = resolve_external_streams(
                &state.http,
                &state.ext_streams,
                tmdb_id,
                q.imdb_id.as_deref(),
                q.title.as_deref(),
                None,
            )
            .await;
            if !fallback.is_empty() {
                attach_movie_subtitles_url(&mut fallback, tmdb_id, q.imdb_id.as_deref());
                return Ok(Json(json!({ "tmdb_id": tmdb_id, "provider": "fallback", "streams": fallback })));
            }
            match err_or_empty {
                Ok(empty) => Ok(Json(json!({ "tmdb_id": tmdb_id, "provider": "fenix", "streams": empty }))),
                Err(e) => Err(e),
            }
        }
    }
}

pub async fn episode_streams(
    State(state): State<AppState>,
    Path((series_id, season, episode)): Path<(i64, i32, i32)>,
    Query(q): Query<StreamQuery>,
) -> Result<Json<serde_json::Value>, AppError> {
    if series_id <= 0 || season < 0 || episode <= 0 {
        return Err(AppError::BadRequest("invalid series/season/episode".into()));
    }
    if q.anime == Some(1) {
        let result = resolve_anime_streams(
            &state.http,
            &state.ext_streams,
            &state.cfg.anime,
            &state.logs,
            series_id,
            q.title.as_deref(),
            q.imdb_id.as_deref(),
            Some(season),
            episode,
        )
        .await;
        return Ok(Json(json!({
            "series_id": series_id,
            "season": season,
            "episode": episode,
            "provider": "anime",
            "providerUsed": result.provider_used,
            "streamUrl": result.stream_url,
            "type": result.media_type,
            "subtitles": result.subtitles,
            "skipTimes": result.skip_times,
            "malId": result.mal_id,
            "streams": result.streams,
        })));
    }

    let fenix_result = match state.tg.clone() {
        Some(tg) => resolve_episode_streams(&tg, &state.db, series_id, season, episode).await,
        None => Err(AppError::NotImplemented("telegram unavailable".into())),
    };
    match fenix_result {
        Ok(mut streams) if !streams.is_empty() => {
            attach_episode_subtitles_url(
                &mut streams,
                series_id,
                season,
                episode,
                q.imdb_id.as_deref(),
            );
            Ok(Json(json!({
                "series_id": series_id,
                "season": season,
                "episode": episode,
                "provider": "fenix",
                "streams": streams,
            })))
        }
        err_or_empty => {
            if let Err(ref e) = err_or_empty {
                tracing::warn!(series_id, season, episode, "fenix episode failed, trying fallback providers: {e:?}");
            }
            let mut fallback = resolve_external_streams(
                &state.http,
                &state.ext_streams,
                series_id,
                q.imdb_id.as_deref(),
                q.title.as_deref(),
                Some((season, episode)),
            )
            .await;
            if !fallback.is_empty() {
                attach_episode_subtitles_url(
                    &mut fallback,
                    series_id,
                    season,
                    episode,
                    q.imdb_id.as_deref(),
                );
                return Ok(Json(json!({
                    "series_id": series_id,
                    "season": season,
                    "episode": episode,
                    "provider": "fallback",
                    "streams": fallback,
                })));
            }
            match err_or_empty {
                Ok(empty) => Ok(Json(json!({
                    "series_id": series_id,
                    "season": season,
                    "episode": episode,
                    "provider": "fenix",
                    "streams": empty,
                }))),
                Err(e) => Err(e),
            }
        }
    }
}

#[derive(Deserialize, Default)]
pub struct SubtitleQuery {
    #[serde(default)]
    imdb_id: Option<String>,
    #[serde(default)]
    video: Option<String>,
    #[serde(default)]
    anime: Option<u8>,
}

pub async fn movie_subtitles(
    State(state): State<AppState>,
    Path(tmdb_id): Path<i64>,
    Query(q): Query<SubtitleQuery>,
) -> Result<Json<SubtitlesResponse>, AppError> {
    if tmdb_id <= 0 {
        return Err(AppError::BadRequest("invalid tmdb_id".into()));
    }
    if q.anime == Some(1) {
        return Ok(Json(SubtitlesResponse {
            status: "disabled",
            subtitles: Vec::new(),
        }));
    }
    let resp = resolve_subtitles(
        &state.http,
        &state.cfg,
        &state.subtitles,
        MediaTarget::Movie {
            tmdb_id,
            imdb_id: q.imdb_id,
            video: q.video,
        },
    )
    .await;
    Ok(Json(resp))
}

pub async fn episode_subtitles(
    State(state): State<AppState>,
    Path((series_id, season, episode)): Path<(i64, i32, i32)>,
    Query(q): Query<SubtitleQuery>,
) -> Result<Json<SubtitlesResponse>, AppError> {
    if series_id <= 0 || season < 0 || episode <= 0 {
        return Err(AppError::BadRequest("invalid series/season/episode".into()));
    }
    if q.anime == Some(1) {
        return Ok(Json(SubtitlesResponse {
            status: "disabled",
            subtitles: Vec::new(),
        }));
    }
    let resp = resolve_subtitles(
        &state.http,
        &state.cfg,
        &state.subtitles,
        MediaTarget::Episode {
            series_id,
            season,
            episode,
            imdb_id: q.imdb_id,
            video: q.video,
        },
    )
    .await;
    Ok(Json(resp))
}

pub async fn subtitle_file(
    State(state): State<AppState>,
    Path(token): Path<String>,
) -> Result<Response, AppError> {
    let Some(vtt) = fetch_subtitle_vtt(&state.http, &state.cfg, &state.subtitles, &token).await else {
        return Err(AppError::NotFound);
    };
    Ok(Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/vtt; charset=utf-8")
        .header(header::CACHE_CONTROL, "private, max-age=3600")
        .body(Body::from(vtt))
        .map_err(|e| AppError::Internal(e.to_string()))?)
}

pub async fn anime_movie_streams(
    State(state): State<AppState>,
    Path(tmdb_id): Path<i64>,
    Query(mut q): Query<StreamQuery>,
) -> Result<Json<serde_json::Value>, AppError> {
    q.anime = Some(1);
    movie_streams(State(state), Path(tmdb_id), Query(q)).await
}

pub async fn anime_episode_streams(
    State(state): State<AppState>,
    Path((series_id, season, episode)): Path<(i64, i32, i32)>,
    Query(mut q): Query<StreamQuery>,
) -> Result<Json<serde_json::Value>, AppError> {
    q.anime = Some(1);
    episode_streams(State(state), Path((series_id, season, episode)), Query(q)).await
}

#[derive(Deserialize)]
pub struct AnimeResolveQuery {
    q: String,
    #[serde(default)]
    tmdb_id: Option<i64>,
}

pub async fn anime_resolve(
    State(state): State<AppState>,
    Query(query): Query<AnimeResolveQuery>,
) -> Result<Json<serde_json::Value>, AppError> {
    if query.q.trim().is_empty() {
        return Err(AppError::BadRequest("missing q".into()));
    }
    let meta = resolve_anime_meta(&state.http, &state.ext_streams, &query.q, query.tmdb_id).await;
    Ok(Json(json!(meta)))
}

#[derive(Deserialize, Default)]
pub struct SkipQuery {
    #[serde(default)]
    length: Option<f64>,
}

pub async fn anime_skip_times(
    State(state): State<AppState>,
    Path((mal_id, episode)): Path<(i64, i32)>,
    Query(q): Query<SkipQuery>,
) -> Result<Json<serde_json::Value>, AppError> {
    if mal_id <= 0 || episode <= 0 {
        return Err(AppError::BadRequest("invalid mal_id or episode".into()));
    }
    let resp = fetch_aniskip(
        &state.http,
        &state.cfg.anime.aniskip_base,
        mal_id,
        episode,
        q.length.unwrap_or(0.0),
    )
    .await;
    Ok(Json(json!(resp)))
}

#[derive(Deserialize, Default)]
pub struct AdminLogsQuery {
    #[serde(default)]
    limit: Option<usize>,
}

/// Authenticated admin log endpoint. It lives under `/api`, so the same Bearer
/// middleware protects it. Entries are structured operational events only;
/// no API keys, tokens, cookies, query strings or stream URLs are stored.
pub async fn admin_logs(
    State(state): State<AppState>,
    Query(q): Query<AdminLogsQuery>,
) -> Json<serde_json::Value> {
    let capacity = state.logs.capacity();
    let limit = q.limit.unwrap_or(100).clamp(1, capacity);
    let logs = state.logs.recent(limit);
    Json(json!({
        "logs": logs,
        "count": logs.len(),
        "capacity": capacity,
    }))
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

pub async fn ext_stream_proxy(
    State(state): State<AppState>,
    Path(token): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    if token.len() < 16 || token.len() > 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::NotFound);
    }
    let ext = state.ext_streams.get(&token).await.ok_or(AppError::NotFound)?;
    let mut req = state.http.request(
        if method == Method::HEAD { reqwest::Method::HEAD } else { reqwest::Method::GET },
        &ext.url,
    );
    if let Some(ref r) = ext.referer {
        req = req.header(reqwest::header::REFERER, r);
    }
    if let Some(ref o) = ext.origin {
        req = req.header(reqwest::header::ORIGIN, o);
    }
    if let Some(range) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        req = req.header(reqwest::header::RANGE, range);
    }
    let upstream = req
        .timeout(std::time::Duration::from_secs(45))
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("upstream stream error: {e}")))?;

    let status = StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut builder = Response::builder().status(status);
    for h in ["content-type", "content-length", "content-range", "accept-ranges", "etag"] {
        if let Some(val) = upstream.headers().get(h).and_then(|v| v.to_str().ok()) {
            builder = builder.header(h, val);
        }
    }
    if method == Method::HEAD {
        return Ok(builder.body(Body::empty()).unwrap());
    }
    let stream = upstream.bytes_stream().map(|res| {
        res.map_err(|e| std::io::Error::other(format!("upstream read error: {e}")))
    });
    Ok(builder
        .body(Body::from_stream(stream))
        .map_err(|e| AppError::Internal(e.to_string()))?)
}

#[derive(Deserialize, Default)]
pub struct HlsQuery {
    #[serde(default)]
    u: Option<String>,
    #[serde(default)]
    s: Option<String>,
}

pub async fn hls_stream_proxy(
    State(state): State<AppState>,
    Path(token): Path<String>,
    Query(q): Query<HlsQuery>,
    method: Method,
) -> Result<Response, AppError> {
    if token.len() < 16 || token.len() > 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::NotFound);
    }
    let ext = state.ext_streams.get(&token).await.ok_or(AppError::NotFound)?;
    let target_url = match (q.u, q.s) {
        (Some(u), Some(sig)) => {
            if !verify_url_sig(&state.hls_secret, &token, &u, &sig) {
                return Err(AppError::BadRequest("invalid hls signature".into()));
            }
            u
        }
        (None, None) => ext.url.clone(),
        _ => return Err(AppError::BadRequest("missing hls signature".into())),
    };

    let mut attempt = 0u8;
    let upstream = loop {
        let mut req = state.http.get(&target_url);
        if let Some(ref r) = ext.referer {
            req = req.header(reqwest::header::REFERER, r);
        }
        if let Some(ref o) = ext.origin {
            req = req.header(reqwest::header::ORIGIN, o);
        }
        let resp = req
            .timeout(std::time::Duration::from_secs(20))
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("hls upstream error: {e}")))?;

        let st = resp.status();
        let len_zero = resp
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| s == "0");
        if (!st.is_success() || len_zero) && attempt == 0 {
            attempt += 1;
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            continue;
        }
        break resp;
    };

    let status = StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    if !upstream.status().is_success() {
        state.logs.warn(
            "hls_upstream_failed",
            None,
            Some(&format!("status={}", upstream.status().as_u16())),
        );
        return Ok(Response::builder().status(status).body(Body::empty()).unwrap());
    }

    let final_url = upstream.url().to_string();
    let content_type = upstream
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_lowercase();
    let is_playlist = content_type.contains("mpegurl")
        || content_type.contains("m3u")
        || final_url.contains(".m3u8")
        || target_url.contains("master.txt")
        || target_url.contains("hls.php");

    if is_playlist {
        let text = upstream
            .text()
            .await
            .map_err(|e| AppError::Internal(format!("hls playlist read error: {e}")))?;
        if text.trim().is_empty() {
            return Ok(Response::builder().status(StatusCode::BAD_GATEWAY).body(Body::empty()).unwrap());
        }
        if text.trim_start().starts_with("#EXTM3U") {
            let rewritten = rewrite_m3u8(&text, &final_url, &token, &state.hls_secret);
            return Ok(Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")
                .header(header::CACHE_CONTROL, "no-store")
                .body(if method == Method::HEAD { Body::empty() } else { Body::from(rewritten) })
                .unwrap());
        }
        return Ok(Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .body(if method == Method::HEAD { Body::empty() } else { Body::from(text) })
            .unwrap());
    }

    let mut builder = Response::builder().status(status);
    if !content_type.is_empty() {
        builder = builder.header(header::CONTENT_TYPE, content_type);
    } else {
        builder = builder.header(header::CONTENT_TYPE, "video/mp2t");
    }
    if let Some(len) = upstream.headers().get(reqwest::header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()) {
        builder = builder.header(header::CONTENT_LENGTH, len);
    }
    if method == Method::HEAD {
        return Ok(builder.body(Body::empty()).unwrap());
    }
    let stream = upstream.bytes_stream().map(|res| {
        res.map_err(|e| std::io::Error::other(format!("hls segment error: {e}")))
    });
    Ok(builder
        .body(Body::from_stream(stream))
        .map_err(|e| AppError::Internal(e.to_string()))?)
}

/// Proxy external VTT/SRT subtitles through a short-lived capability token.
/// Upstream fetch uses the provider Referer/Origin headers. SRT is converted
/// to WebVTT; the response is always `text/vtt`.
pub async fn vtt_stream_proxy(
    State(state): State<AppState>,
    Path(token): Path<String>,
    method: Method,
) -> Result<Response, AppError> {
    if token.len() < 16 || token.len() > 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::NotFound);
    }
    let subtitle = state
        .ext_streams
        .get_subtitle(&token)
        .await
        .ok_or(AppError::NotFound)?;
    let mut req = state
        .http
        .get(&subtitle.url)
        .timeout(std::time::Duration::from_secs(12));
    if let Some(ref r) = subtitle.referer {
        req = req.header(reqwest::header::REFERER, r);
    }
    if let Some(ref o) = subtitle.origin {
        req = req.header(reqwest::header::ORIGIN, o);
    }
    let upstream = req.send().await.map_err(|_| {
        state
            .logs
            .warn("vtt_upstream_failed", None, Some("request error"));
        AppError::Upstream("subtitle upstream error".into())
    })?;
    if !upstream.status().is_success() {
        let code = upstream.status().as_u16();
        state
            .logs
            .warn("vtt_upstream_failed", None, Some(&format!("status={code}")));
        return Err(AppError::Upstream(format!("subtitle upstream status {code}")));
    }
    if method == Method::HEAD {
        return Ok(Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/vtt; charset=utf-8")
            .header(header::CACHE_CONTROL, "private, max-age=3600")
            .body(Body::empty())
            .unwrap());
    }
    let bytes = upstream
        .bytes()
        .await
        .map_err(|_| AppError::Upstream("subtitle read error".into()))?;
    if bytes.len() > 2 * 1024 * 1024 {
        return Err(AppError::Upstream("subtitle too large".into()));
    }
    let text = String::from_utf8_lossy(&bytes);
    let vtt = normalize_vtt(&text);
    Ok(Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/vtt; charset=utf-8")
        .header(header::CACHE_CONTROL, "private, max-age=3600")
        .body(Body::from(vtt))
        .unwrap())
}

pub async fn not_found() -> impl IntoResponse {
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "error": "not_found", "message": "not found" })),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_stream(file_name: &str) -> StreamResponse {
        StreamResponse {
            token: "a".repeat(48),
            title: "Sample".into(),
            description: "".into(),
            quality: "FHD".into(),
            mime_type: "video/mp4".into(),
            size_bytes: 1024,
            file_name: file_name.into(),
            playback_url: "/stream/aaa".into(),
            subtitles_url: None,
            provider: None,
            is_hls: false,
            subtitles: Vec::new(),
            skip_times: None,
        }
    }

    #[test]
    fn attaches_subtitles_url_for_movies_and_episodes_with_sanitized_hints() {
        let mut mv = vec![sample_stream("The.Martian.2015.1080p.WEB-DL.mkv")];
        attach_movie_subtitles_url(&mut mv, 286217, Some("tt3659388"));
        assert_eq!(
            mv[0].subtitles_url.as_deref(),
            Some("/api/movies/286217/subtitles?imdb_id=tt3659388&video=The.Martian.2015.1080p.WEB-DL.mkv")
        );

        let mut ep = vec![sample_stream("mgeb_1396_1.mp4")];
        attach_episode_subtitles_url(&mut ep, 1396, 1, 2, Some("invalid_imdb"));
        assert_eq!(
            ep[0].subtitles_url.as_deref(),
            Some("/api/series/1396/subtitles/1/2")
        );
    }
}
