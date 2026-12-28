use std::sync::Arc;
use std::time::Instant;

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
use crate::content::{ContentKind, PlaybackUnit, RawUnitParams};
use crate::error::AppError;
use crate::id::{encode_content_id, parse_id_segment, ContentIdParam, ContentRoutePath};
use crate::logs::LogContext;
use crate::providers::{
    fetch_aniskip, normalize_vtt, resolve_anime_meta, resolve_anime_streams,
    resolve_external_streams, rewrite_m3u8, url_encode, verify_url_sig,
};
use crate::r2_cache::{
    sha256_hex, CacheIdentity, FillRequest, MediaKind, OriginContext, StreamSource, UserScope,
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
        "r2_cache_enabled": state.r2_cache.is_enabled(),
        "r2_cache_soft_limit_bytes": state.cfg.r2.soft_limit_bytes,
        "catalog": stats.map(|s| json!({
            "updated_at": s.updated_at,
            "movies": s.movies,
            "series": s.series,
        })),
    }))
}

pub async fn catalog_sync(
    State(state): State<AppState>,
) -> Result<Json<serde_json::Value>, AppError> {
    let tg = require_tg(&state)?;
    let stats = sync_catalog(&tg, &state.db, state.cfg.catalog_max_bytes).await?;
    Ok(Json(json!({
        "updated_at": stats.updated_at,
        "movies": stats.movies,
        "series": stats.series,
    })))
}

pub async fn catalog_get(
    State(state): State<AppState>,
) -> Result<Json<serde_json::Value>, AppError> {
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
    #[serde(default)]
    season: Option<i32>,
    #[serde(default)]
    episode: Option<i32>,
    #[serde(default)]
    module: Option<i32>,
    #[serde(default)]
    lesson: Option<i32>,
    #[serde(default)]
    chapter: Option<i32>,
}

impl StreamQuery {
    fn raw_units(&self) -> RawUnitParams {
        RawUnitParams {
            season: self.season,
            episode: self.episode,
            module: self.module,
            lesson: self.lesson,
            chapter: self.chapter,
        }
    }
}

fn origin_ctx(state: &AppState) -> OriginContext {
    OriginContext {
        tg: state.tg.clone(),
        stream_sem: state.stream_sem.clone(),
        ext_streams: state.ext_streams.clone(),
    }
}

async fn attach_r2_cache_bindings(
    state: &AppState,
    streams: &mut [StreamResponse],
    user: &UserScope,
    media_kind: MediaKind,
    media_id: i64,
    season: i32,
    episode: i32,
) {
    if !state.r2_cache.is_enabled() {
        return;
    }
    for s in streams.iter_mut() {
        let is_hls = s.playback_url.starts_with("/stream/hls/");
        let is_ext = is_hls || s.playback_url.starts_with("/stream/ext/");
        let (source, stream_id) = if is_ext {
            let ext_hash = match state.ext_streams.get(&s.token).await {
                Some(ext) => sha256_hex(ext.url.as_bytes())[..24].to_string(),
                None => sha256_hex(s.file_name.as_bytes())[..24].to_string(),
            };
            let prefix = if is_hls { "hls" } else { "ext" };
            (
                StreamSource::External {
                    ext_token: s.token.clone(),
                },
                format!("{prefix}:{ext_hash}"),
            )
        } else {
            let file_id = state
                .db
                .get_selection(&s.token)
                .ok()
                .flatten()
                .and_then(|sel| load_selection_file(&sel).ok())
                .map(|f| f.id.to_string())
                .unwrap_or_else(|| s.token.clone());
            (
                StreamSource::Telegram {
                    selection_token: s.token.clone(),
                },
                format!("tg:{file_id}"),
            )
        };
        let identity = CacheIdentity {
            user: user.clone(),
            media_kind,
            media_id,
            season,
            episode,
            stream_id,
        };
        if let Ok(cache_token) =
            state
                .r2_cache
                .register_stream(&identity, source, &s.token, &s.mime_type, s.size_bytes)
        {
            if !is_hls {
                s.cache_playback_url = Some(format!("/api/cache/segment/{cache_token}"));
            }
            s.cache_token = Some(cache_token);
        }
    }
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

fn ensure_implemented(kind: ContentKind) -> Result<(), AppError> {
    if !kind.spec().implemented {
        return Err(AppError::UnimplementedType(format!(
            "content type '{}' is not yet implemented",
            kind.segment()
        )));
    }
    Ok(())
}

async fn resolve_content_streams(
    state: &AppState,
    kind: ContentKind,
    item_id: i64,
    unit: PlaybackUnit,
    q: &StreamQuery,
    headers: &HeaderMap,
) -> Result<Json<serde_json::Value>, AppError> {
    ensure_implemented(kind)?;
    if item_id <= 0 {
        return Err(AppError::BadRequest("invalid content id".into()));
    }
    let effective_kind = if q.anime == Some(1) {
        match kind {
            ContentKind::Movie => ContentKind::AnimeMovie,
            ContentKind::Series => ContentKind::AnimeSeries,
            other => other,
        }
    } else {
        kind
    };

    let sqid = encode_content_id(effective_kind, item_id)?;
    let user = UserScope::from_headers(headers);
    let (season, episode) = unit.as_season_episode();
    let is_episodic = matches!(unit, PlaybackUnit::Episodic { .. });
    let r2_kind = effective_kind.spec().r2_kind.unwrap_or(MediaKind::Movie);
    let play_started = Instant::now();
    let play_context = || LogContext {
        user_hash: Some(user.hash.clone()),
        content_type: Some(effective_kind.segment().to_string()),
        title: q.title.clone(),
        tmdb_id: Some(item_id),
        season: is_episodic.then_some(season),
        episode: is_episodic.then_some(episode),
        query: q.title.clone(),
        ..Default::default()
    };
    state.logs.push_context(
        "info",
        "play_attempt",
        None,
        Some("play request received"),
        play_context(),
    );

    if effective_kind.spec().is_anime {
        state.logs.push_context(
            "info",
            "play_source_search",
            Some("animesfhd"),
            Some("searching anime source by title, season and episode"),
            play_context(),
        );
        let mut result = resolve_anime_streams(
            &state.http,
            &state.ext_streams,
            &state.cfg.anime,
            &state.logs,
            item_id,
            q.title.as_deref(),
            q.imdb_id.as_deref(),
            if is_episodic { Some(season) } else { None },
            if is_episodic { episode } else { 1 },
        )
        .await;
        state.logs.push_context(
            if result.streams.is_empty() { "warn" } else { "info" },
            "play_resolution",
            Some(&result.provider_used),
            Some("anime source resolution completed"),
            LogContext {
                result_count: Some(result.streams.len()),
                duration_ms: Some(play_started.elapsed().as_millis()),
                ..play_context()
            },
        );
        if is_episodic {
            attach_episode_subtitles_url(
                &mut result.streams,
                item_id,
                season,
                episode,
                q.imdb_id.as_deref(),
            );
        } else {
            attach_movie_subtitles_url(&mut result.streams, item_id, q.imdb_id.as_deref());
        }
        attach_r2_cache_bindings(
            state,
            &mut result.streams,
            &user,
            r2_kind,
            item_id,
            season,
            episode,
        )
        .await;
        let mut body = json!({
            "id": sqid,
            "content_type": effective_kind.segment(),
            "provider": "anime",
            "providerUsed": result.provider_used,
            "streamUrl": result.stream_url,
            "type": result.media_type,
            "subtitles": result.subtitles,
            "skipTimes": result.skip_times,
            "malId": result.mal_id,
            "streams": result.streams,
        });
        if is_episodic {
            body["series_id"] = json!(item_id);
            body["season"] = json!(season);
            body["episode"] = json!(episode);
        } else {
            body["tmdb_id"] = json!(item_id);
        }
        return Ok(Json(body));
    }

    let fenix_result = match state.tg.clone() {
        Some(tg) => {
            state.logs.push_context(
                "info",
                "play_source_search",
                Some("fenix"),
                Some("searching catalog by TMDB id"),
                play_context(),
            );
            if is_episodic {
                resolve_episode_streams(&tg, &state.db, item_id, season, episode).await
            } else {
                resolve_movie_streams(&tg, &state.db, item_id).await
            }
        }
        None => Err(AppError::NotImplemented("telegram unavailable".into())),
    };

    let (provider, mut streams) = match fenix_result {
        Ok(streams) if !streams.is_empty() => ("fenix", streams),
        err_or_empty => {
            if let Err(ref e) = err_or_empty {
                tracing::warn!(
                    item_id,
                    kind = effective_kind.segment(),
                    "fenix stream failed, trying fallback providers: {e:?}"
                );
            }
            state.logs.push_context(
                "info",
                "play_source_search",
                Some("external"),
                Some("searching fallback sources by title and external id"),
                play_context(),
            );
            let fallback = resolve_external_streams(
                &state.http,
                &state.ext_streams,
                item_id,
                q.imdb_id.as_deref(),
                q.title.as_deref(),
                if is_episodic { Some((season, episode)) } else { None },
            )
            .await;
            if !fallback.is_empty() {
                ("fallback", fallback)
            } else {
                match err_or_empty {
                    Ok(empty) => ("fenix", empty),
                    Err(e) => return Err(e),
                }
            }
        }
    };

    if !streams.is_empty() {
        if is_episodic {
            attach_episode_subtitles_url(&mut streams, item_id, season, episode, q.imdb_id.as_deref());
        } else {
            attach_movie_subtitles_url(&mut streams, item_id, q.imdb_id.as_deref());
        }
        attach_r2_cache_bindings(state, &mut streams, &user, r2_kind, item_id, season, episode).await;
    }

    state.logs.push_context(
        if streams.is_empty() { "warn" } else { "info" },
        "play_resolution",
        Some(provider),
        Some("source resolution completed"),
        LogContext {
            result_count: Some(streams.len()),
            duration_ms: Some(play_started.elapsed().as_millis()),
            ..play_context()
        },
    );

    let mut body = json!({
        "id": sqid,
        "content_type": effective_kind.segment(),
        "provider": provider,
        "streams": streams,
    });
    if is_episodic {
        body["series_id"] = json!(item_id);
        body["season"] = json!(season);
        body["episode"] = json!(episode);
    } else {
        body["tmdb_id"] = json!(item_id);
    }
    Ok(Json(body))
}

pub async fn content_get(
    State(state): State<AppState>,
    path: ContentRoutePath,
    Query(q): Query<StreamQuery>,
) -> Result<Json<serde_json::Value>, AppError> {
    let (kind, item_id, sqid) = path.resolve(q.raw_units().has_episodic_hint())?;
    ensure_implemented(kind)?;
    let rating = state.db.catalog_lookup(kind.spec().catalog_type, item_id)?;
    Ok(Json(json!({
        "id": sqid,
        "raw_id": item_id,
        "content_type": kind.segment(),
        "label": kind.spec().label,
        "tmdb_type": kind.spec().tmdb_type,
        "is_anime": kind.spec().is_anime,
        "implemented": kind.spec().implemented,
        "in_catalog": rating.is_some(),
        "rating": rating,
    })))
}

pub async fn content_streams(
    State(state): State<AppState>,
    path: ContentRoutePath,
    Query(q): Query<StreamQuery>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, AppError> {
    let units = q.raw_units();
    let (kind, item_id, _) = path.resolve(units.has_episodic_hint())?;
    ensure_implemented(kind)?;
    let unit = units.resolve(kind)?;
    resolve_content_streams(&state, kind, item_id, unit, &q, &headers).await
}

pub async fn content_subtitles(
    State(state): State<AppState>,
    path: ContentRoutePath,
    Query(q): Query<SubtitleQuery>,
) -> Result<Json<SubtitlesResponse>, AppError> {
    let units = q.raw_units();
    let (kind, item_id, _) = path.resolve(units.has_episodic_hint())?;
    ensure_implemented(kind)?;
    if kind.spec().is_anime || q.anime == Some(1) {
        return Ok(Json(SubtitlesResponse {
            status: "disabled",
            subtitles: Vec::new(),
        }));
    }
    let unit = units.resolve(kind)?;
    let target = match unit {
        PlaybackUnit::Episodic { season, episode } => MediaTarget::Episode {
            series_id: item_id,
            season,
            episode,
            imdb_id: q.imdb_id,
            video: q.video,
        },
        _ => MediaTarget::Movie {
            tmdb_id: item_id,
            imdb_id: q.imdb_id,
            video: q.video,
        },
    };
    let resp = resolve_subtitles(&state.http, &state.cfg, &state.subtitles, target).await;
    Ok(Json(resp))
}

pub async fn content_seasons(
    State(state): State<AppState>,
    path: ContentRoutePath,
) -> Result<Json<serde_json::Value>, AppError> {
    let (kind, item_id, sqid) = path.resolve(true)?;
    ensure_implemented(kind)?;
    if !matches!(kind, ContentKind::Series | ContentKind::AnimeSeries) {
        return Err(AppError::BadRequest(
            "seasons are only supported for episodic content".into(),
        ));
    }
    let tg = require_tg(&state)?;
    let seasons = get_seasons(&tg, item_id).await?;
    Ok(Json(json!({
        "id": sqid,
        "content_type": kind.segment(),
        "series_id": item_id,
        "seasons": seasons,
    })))
}

pub async fn movie_streams(
    State(state): State<AppState>,
    id: ContentIdParam,
    Query(q): Query<StreamQuery>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, AppError> {
    let kind = if q.anime == Some(1) {
        ContentKind::AnimeMovie
    } else {
        ContentKind::Movie
    };
    let tmdb_id = id.resolve_for_kind(kind).or_else(|e| {
        if q.anime == Some(1) {
            id.resolve_for_kind(ContentKind::Movie)
        } else {
            Err(e)
        }
    })?;
    resolve_content_streams(&state, kind, tmdb_id, PlaybackUnit::Standalone, &q, &headers).await
}

pub async fn episode_streams(
    State(state): State<AppState>,
    Path((raw_series_id, season, episode)): Path<(String, i32, i32)>,
    Query(q): Query<StreamQuery>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, AppError> {
    let parsed = parse_id_segment(&raw_series_id)?;
    let kind = if q.anime == Some(1) {
        ContentKind::AnimeSeries
    } else {
        ContentKind::Series
    };
    if let Some(decoded_kind) = parsed.kind {
        let allowed = decoded_kind == kind
            || (q.anime == Some(1) && decoded_kind == ContentKind::Series);
        if !allowed {
            return Err(AppError::NotFound);
        }
    }
    let unit = RawUnitParams {
        season: Some(season),
        episode: Some(episode),
        ..Default::default()
    }
    .resolve(kind)?;
    resolve_content_streams(&state, kind, parsed.raw_id, unit, &q, &headers).await
}

#[derive(Deserialize, Default)]
pub struct SubtitleQuery {
    #[serde(default)]
    imdb_id: Option<String>,
    #[serde(default)]
    video: Option<String>,
    #[serde(default)]
    anime: Option<u8>,
    #[serde(default)]
    season: Option<i32>,
    #[serde(default)]
    episode: Option<i32>,
    #[serde(default)]
    module: Option<i32>,
    #[serde(default)]
    lesson: Option<i32>,
    #[serde(default)]
    chapter: Option<i32>,
}

impl SubtitleQuery {
    fn raw_units(&self) -> RawUnitParams {
        RawUnitParams {
            season: self.season,
            episode: self.episode,
            module: self.module,
            lesson: self.lesson,
            chapter: self.chapter,
        }
    }
}

pub async fn movie_subtitles(
    State(state): State<AppState>,
    id: ContentIdParam,
    Query(q): Query<SubtitleQuery>,
) -> Result<Json<SubtitlesResponse>, AppError> {
    let tmdb_id = id.resolve_for_kind(ContentKind::Movie)?;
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
    Path((raw_series_id, season, episode)): Path<(String, i32, i32)>,
    Query(q): Query<SubtitleQuery>,
) -> Result<Json<SubtitlesResponse>, AppError> {
    let parsed = parse_id_segment(&raw_series_id)?;
    if let Some(decoded_kind) = parsed.kind {
        if decoded_kind != ContentKind::Series {
            return Err(AppError::NotFound);
        }
    }
    let series_id = parsed.raw_id;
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
    let Some(vtt) = fetch_subtitle_vtt(&state.http, &state.cfg, &state.subtitles, &token).await
    else {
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
    id: ContentIdParam,
    Query(mut q): Query<StreamQuery>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, AppError> {
    q.anime = Some(1);
    movie_streams(State(state), id, Query(q), headers).await
}

pub async fn anime_episode_streams(
    State(state): State<AppState>,
    path: Path<(String, i32, i32)>,
    Query(mut q): Query<StreamQuery>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, AppError> {
    q.anime = Some(1);
    episode_streams(State(state), path, Query(q), headers).await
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
    id: ContentIdParam,
) -> Result<Json<serde_json::Value>, AppError> {
    let series_id = match id.0.kind {
        Some(ContentKind::Series | ContentKind::AnimeSeries) | None => id.0.raw_id,
        Some(_) => return Err(AppError::NotFound),
    };
    let tg = require_tg(&state)?;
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
    id: ContentIdParam,
    Query(q): Query<NextQuery>,
) -> Result<Json<serde_json::Value>, AppError> {
    let series_id = match id.0.kind {
        Some(ContentKind::Series | ContentKind::AnimeSeries) | None => id.0.raw_id,
        Some(_) => return Err(AppError::NotFound),
    };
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
    let mut sel = state.db.get_selection(&token)?.ok_or(AppError::NotFound)?;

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

    let range_header = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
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
            header::HeaderValue::from_str(&mime)
                .unwrap_or_else(|_| header::HeaderValue::from_static("video/mp4")),
        )
        .header(header::CONTENT_LENGTH, length.to_string())
        .header(header::ACCEPT_RANGES, "bytes")
        .header("X-Cache-Status", "BYPASS");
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
    let ext = state
        .ext_streams
        .get(&token)
        .await
        .ok_or(AppError::NotFound)?;
    let mut req = state.http.request(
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
    if let Some(range) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        req = req.header(reqwest::header::RANGE, range);
    }
    let upstream = req
        .timeout(std::time::Duration::from_secs(45))
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("upstream stream error: {e}")))?;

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
        .map(|res| res.map_err(|e| std::io::Error::other(format!("upstream read error: {e}"))));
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
    headers: HeaderMap,
) -> Result<Response, AppError> {
    if token.len() < 16 || token.len() > 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::NotFound);
    }
    let user = UserScope::from_headers(&headers);
    let ext = state
        .ext_streams
        .get(&token)
        .await
        .ok_or(AppError::NotFound)?;
    let is_signed_segment = q.u.is_some();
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

    if is_signed_segment
        && state.r2_cache.is_enabled()
        && !target_url.contains(".m3u8")
        && !target_url.contains("master.txt")
        && !target_url.contains("hls.php")
    {
        if let Some(hit_resp) = state
            .r2_cache
            .try_serve_hls_hit(&token, &user, &target_url, method.clone())
            .await
        {
            return Ok(hit_resp);
        }
    }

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

    let status =
        StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    if !upstream.status().is_success() {
        state.logs.warn(
            "hls_upstream_failed",
            None,
            Some(&format!("status={}", upstream.status().as_u16())),
        );
        return Ok(Response::builder()
            .status(status)
            .body(Body::empty())
            .unwrap());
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
            return Ok(Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(Body::empty())
                .unwrap());
        }
        if text.trim_start().starts_with("#EXTM3U") {
            let rewritten = rewrite_m3u8(&text, &final_url, &token, &state.hls_secret);
            return Ok(Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")
                .header(header::CACHE_CONTROL, "no-store")
                .header("X-Cache-Status", "BYPASS")
                .body(if method == Method::HEAD {
                    Body::empty()
                } else {
                    Body::from(rewritten)
                })
                .unwrap());
        }
        return Ok(Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .header("X-Cache-Status", "BYPASS")
            .body(if method == Method::HEAD {
                Body::empty()
            } else {
                Body::from(text)
            })
            .unwrap());
    }

    let miss_status = if state.r2_cache.is_enabled() && is_signed_segment {
        "MISS"
    } else {
        "BYPASS"
    };
    let mut builder = Response::builder()
        .status(status)
        .header("X-Cache-Status", miss_status);
    let effective_ct = if !content_type.is_empty() {
        content_type.clone()
    } else {
        "video/mp2t".to_string()
    };
    builder = builder.header(header::CONTENT_TYPE, &effective_ct);
    if let Some(len) = upstream
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
    {
        builder = builder.header(header::CONTENT_LENGTH, len);
    }
    if method == Method::HEAD {
        return Ok(builder.body(Body::empty()).unwrap());
    }
    if is_signed_segment && state.r2_cache.is_enabled() {
        state.r2_cache.spawn_fill_hls_segment(
            &token,
            &user,
            target_url.clone(),
            ext.referer.clone(),
            ext.origin.clone(),
            effective_ct,
        );
    }
    let stream = upstream
        .bytes_stream()
        .map(|res| res.map_err(|e| std::io::Error::other(format!("hls segment error: {e}"))));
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
        return Err(AppError::Upstream(format!(
            "subtitle upstream status {code}"
        )));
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

#[derive(Deserialize, Default)]
pub struct CacheQuery {
    #[serde(default)]
    segment: Option<u64>,
}

pub async fn cache_availability(
    State(state): State<AppState>,
    Path(token): Path<String>,
    Query(q): Query<CacheQuery>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let user = UserScope::from_headers(&headers);
    let rec = state.r2_cache.resolve_stream_for_user(&token, &user)?;
    let range_header = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    let avail = state.r2_cache.availability(&rec, range_header, q.segment)?;
    let cache_status = if !avail.enabled {
        "BYPASS"
    } else if avail.fully_cached || avail.requested_range_cached == Some(true) {
        "HIT"
    } else if avail.cached_segments > 0 {
        "PARTIAL"
    } else {
        "MISS"
    };
    let mut response = Json(avail).into_response();
    response.headers_mut().insert(
        "x-cache-status",
        header::HeaderValue::from_static(cache_status),
    );
    Ok(response)
}

pub async fn cache_segment(
    State(state): State<AppState>,
    Path(token): Path<String>,
    Query(q): Query<CacheQuery>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let user = UserScope::from_headers(&headers);
    let rec = state.r2_cache.resolve_stream_for_user(&token, &user)?;
    let range_header = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    state
        .r2_cache
        .serve_stream(rec, method, range_header, q.segment, origin_ctx(&state))
        .await
}

pub async fn cache_fill(
    State(state): State<AppState>,
    Path(token): Path<String>,
    Query(q): Query<CacheQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, AppError> {
    let user = UserScope::from_headers(&headers);
    let rec = state.r2_cache.resolve_stream_for_user(&token, &user)?;
    let req: FillRequest = if body.is_empty() {
        FillRequest {
            segment: q.segment,
            ..Default::default()
        }
    } else {
        serde_json::from_slice(&body)
            .map_err(|e| AppError::BadRequest(format!("invalid fill payload: {e}")))?
    };
    let resp = state
        .r2_cache
        .enqueue_fill(rec, req, origin_ctx(&state))
        .await?;
    let status = if resp.status == "accepted" {
        StatusCode::ACCEPTED
    } else {
        StatusCode::OK
    };
    let cache_status = match resp.status {
        "accepted" => "FILL",
        "disabled" | "unavailable" => "BYPASS",
        _ => "MISS",
    };
    let mut response = (status, Json(resp)).into_response();
    response.headers_mut().insert(
        "x-cache-status",
        header::HeaderValue::from_static(cache_status),
    );
    Ok(response)
}

#[derive(Deserialize)]
pub struct MyListAddQuery {
    #[serde(rename = "type")]
    media_type: String,
    tmdb_id: i64,
    title: String,
    #[serde(default)]
    poster_url: Option<String>,
}

#[derive(Deserialize)]
pub struct MyListRemoveQuery {
    #[serde(rename = "type")]
    media_type: String,
    tmdb_id: i64,
}

pub async fn my_list_get(State(state): State<AppState>) -> Result<Json<serde_json::Value>, AppError> {
    let items = state.db.my_list_get_all()?;
    let json_items: Vec<serde_json::Value> = items
        .into_iter()
        .map(|item| json!({
            "id": item.id,
            "type": item.media_type,
            "tmdb_id": item.tmdb_id,
            "title": item.title,
            "poster_url": item.poster_url,
            "added_at": item.added_at,
        }))
        .collect();
    Ok(Json(json!({ "items": json_items })))
}

pub async fn my_list_get_by_type(
    State(state): State<AppState>,
    Path(media_type): Path<String>,
) -> Result<Json<serde_json::Value>, AppError> {
    if media_type != "movie" && media_type != "series" {
        return Err(AppError::BadRequest("type must be movie or series".into()));
    }
    let items = state.db.my_list_get_by_type(&media_type)?;
    let json_items: Vec<serde_json::Value> = items
        .into_iter()
        .map(|item| json!({
            "id": item.id,
            "type": item.media_type,
            "tmdb_id": item.tmdb_id,
            "title": item.title,
            "poster_url": item.poster_url,
            "added_at": item.added_at,
        }))
        .collect();
    Ok(Json(json!({ "items": json_items })))
}

pub async fn my_list_add(
    State(state): State<AppState>,
    Query(q): Query<MyListAddQuery>,
) -> Result<Json<serde_json::Value>, AppError> {
    if q.media_type != "movie" && q.media_type != "series" {
        return Err(AppError::BadRequest("type must be movie or series".into()));
    }
    if q.tmdb_id <= 0 {
        return Err(AppError::BadRequest("invalid tmdb_id".into()));
    }
    if q.title.trim().is_empty() {
        return Err(AppError::BadRequest("title cannot be empty".into()));
    }
    state.db.my_list_add(&q.media_type, q.tmdb_id, &q.title, q.poster_url.as_deref())?;
    Ok(Json(json!({
        "success": true,
        "message": "Item added to Minha Lista",
        "type": q.media_type,
        "tmdb_id": q.tmdb_id,
    })))
}

pub async fn my_list_remove(
    State(state): State<AppState>,
    Query(q): Query<MyListRemoveQuery>,
) -> Result<Json<serde_json::Value>, AppError> {
    if q.media_type != "movie" && q.media_type != "series" {
        return Err(AppError::BadRequest("type must be movie or series".into()));
    }
    if q.tmdb_id <= 0 {
        return Err(AppError::BadRequest("invalid tmdb_id".into()));
    }
    let removed = state.db.my_list_remove(&q.media_type, q.tmdb_id)?;
    if removed == 0 {
        return Err(AppError::NotFound);
    }
    Ok(Json(json!({
        "success": true,
        "message": "Item removed from Minha Lista",
        "type": q.media_type,
        "tmdb_id": q.tmdb_id,
    })))
}

pub async fn my_list_check(
    State(state): State<AppState>,
    Query(q): Query<MyListRemoveQuery>,
) -> Result<Json<serde_json::Value>, AppError> {
    if q.media_type != "movie" && q.media_type != "series" {
        return Err(AppError::BadRequest("type must be movie or series".into()));
    }
    if q.tmdb_id <= 0 {
        return Err(AppError::BadRequest("invalid tmdb_id".into()));
    }
    let exists = state.db.my_list_contains(&q.media_type, q.tmdb_id)?;
    Ok(Json(json!({
        "type": q.media_type,
        "tmdb_id": q.tmdb_id,
        "in_list": exists,
    })))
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
            kind: None,
            is_hls: false,
            subtitles: Vec::new(),
            skip_times: None,
            cache_token: None,
            cache_playback_url: None,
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

    #[tokio::test]
    async fn cache_endpoints_enforce_user_isolation_and_hide_r2_credentials() {
        use axum::routing::{get, post, put};
        use tokio::net::TcpListener;
        use tokio::sync::RwLock;

        // Mock Origin
        let payload: Vec<u8> = (0..4096).map(|i| (i % 173) as u8).collect();
        let origin_payload = Arc::new(payload.clone());
        let origin_app = axum::Router::new().route(
            "/media.mp4",
            get({
                let p = origin_payload.clone();
                move |headers: HeaderMap| {
                    let p = p.clone();
                    async move {
                        let total = p.len() as u64;
                        if let Some(rh) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
                            if let RangeParse::Single(r) = parse_range(Some(rh), total) {
                                let slice = p[r.start as usize..=r.end as usize].to_vec();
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
                        }
                        Response::builder()
                            .status(StatusCode::OK)
                            .header(header::CONTENT_LENGTH, total.to_string())
                            .body(Body::from((*p).clone()))
                            .unwrap()
                    }
                }
            }),
        );
        let origin_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin_addr = origin_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(origin_listener, origin_app).await;
        });

        // Mock R2
        let r2_objs: Arc<RwLock<std::collections::HashMap<String, Vec<u8>>>> =
            Arc::new(RwLock::new(std::collections::HashMap::new()));
        let r2_app = axum::Router::new().route(
            "/{bucket}/{*key}",
            put({
                let objs = r2_objs.clone();
                move |Path((b, k)): Path<(String, String)>, body: Bytes| {
                    let objs = objs.clone();
                    async move {
                        objs.write().await.insert(format!("{b}/{k}"), body.to_vec());
                        StatusCode::OK
                    }
                }
            })
            .get({
                let objs = r2_objs.clone();
                move |Path((b, k)): Path<(String, String)>, headers: HeaderMap| {
                    let objs = objs.clone();
                    async move {
                        let map = objs.read().await;
                        let Some(data) = map.get(&format!("{b}/{k}")) else {
                            return StatusCode::NOT_FOUND.into_response();
                        };
                        let total = data.len() as u64;
                        if let Some(rh) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
                            if let RangeParse::Single(r) = parse_range(Some(rh), total) {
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
                        }
                        Response::builder()
                            .status(StatusCode::OK)
                            .header(header::CONTENT_LENGTH, total.to_string())
                            .body(Body::from(data.clone()))
                            .unwrap()
                    }
                }
            }),
        );
        let r2_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let r2_addr = r2_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(r2_listener, r2_app).await;
        });

        let dir = std::env::temp_dir().join(format!(
            "fenix_api_r2_test_{}",
            crate::r2_cache::new_opaque_token()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = Arc::new(crate::db::Db::open(&dir.join("test.db")).unwrap());
        let http = reqwest::Client::new();
        let r2_cfg = crate::config::R2CacheConfig {
            enabled: true,
            endpoint: Some(format!("http://{r2_addr}")),
            bucket: Some("secret-bucket-name".into()),
            region: "auto".into(),
            access_key_id: Some("super_secret_ak".into()),
            secret_access_key: Some("super_secret_sk".into()),
            key_prefix: "v1".into(),
            soft_limit_bytes: 9_800_000_000,
            segment_bytes: 2048,
            ttl_secs: 3600,
            max_concurrent_fills: 2,
            fill_on_miss: true,
            request_timeout_ms: 5000,
        };
        let cfg = Arc::new(crate::config::Config {
            bind: "127.0.0.1:0".parse().unwrap(),
            api_key_hash: crate::config::sha256(b"0123456789abcdef0123456789abcdef"),
            data_dir: dir.clone(),
            db_path: dir.join("test.db"),
            session_db_path: dir.join("session.db"),
            api_id: None,
            api_hash: None,
            bot_username: "test".into(),
            stream_token_ttl_secs: 3600,
            catalog_max_bytes: 1024,
            max_concurrent_streams: 2,
            allowed_origins: vec![],
            allowed_ips: vec![],
            wyzie_api_key: None,
            wyzie_base_url: "https://sub.wyzie.io".into(),
            wyzie_timeout_ms: 1000,
            wyzie_cache_ttl_secs: 3600,
            r2: r2_cfg.clone(),
            anime: crate::config::AnimeConfig::default(),
            log_capacity: 100,
        });
        let ext_streams = crate::providers::ExtStore::default();
        let ext_token = ext_streams
            .insert(crate::providers::ExtStream {
                url: format!("http://{origin_addr}/media.mp4"),
                referer: None,
                origin: None,
                mime_type: "video/mp4".into(),
                is_hls: false,
                created_at: now_secs(),
            })
            .await;
        let r2_cache = crate::r2_cache::R2Cache::new(r2_cfg, db.clone(), http.clone());
        let state = AppState {
            cfg,
            db,
            tg: None,
            tg_error: None,
            stream_sem: Arc::new(tokio::sync::Semaphore::new(4)),
            http: http.clone(),
            ext_streams,
            subtitles: crate::subtitles::SubtitleStore::default(),
            r2_cache,
            hls_secret: [1u8; 32],
            logs: crate::logs::LogStore::new(100),
        };

        let mut streams = vec![StreamResponse {
            token: ext_token.clone(),
            title: "Test Anime".into(),
            description: "".into(),
            quality: "1080p".into(),
            mime_type: "video/mp4".into(),
            size_bytes: 4096,
            file_name: "ep1.mp4".into(),
            playback_url: format!("/stream/ext/{ext_token}"),
            subtitles_url: None,
            provider: None,
            kind: None,
            is_hls: false,
            subtitles: Vec::new(),
            skip_times: None,
            cache_token: None,
            cache_playback_url: None,
        }];
        let alice = UserScope::from_raw(Some("alice"));
        attach_r2_cache_bindings(
            &state,
            &mut streams,
            &alice,
            MediaKind::AnimeSeries,
            101,
            1,
            1,
        )
        .await;
        let cache_token = streams[0].cache_token.clone().unwrap();

        let app = axum::Router::new()
            .route("/api/cache/availability/{token}", get(cache_availability))
            .route(
                "/api/cache/segment/{token}",
                get(cache_segment).head(cache_segment),
            )
            .route("/api/cache/fill/{token}", post(cache_fill))
            .with_state(state);
        let api_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api_addr = api_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(api_listener, app).await;
        });

        // Bob cannot inspect Alice's token.
        let bob_resp = http
            .get(format!(
                "http://{api_addr}/api/cache/availability/{cache_token}"
            ))
            .header("X-Fenix-User", "bob")
            .send()
            .await
            .unwrap();
        assert_eq!(bob_resp.status(), StatusCode::NOT_FOUND);

        // Alice triggers async fill (202 Accepted), response hides all R2 secrets.
        let fill_resp = http
            .post(format!("http://{api_addr}/api/cache/fill/{cache_token}"))
            .header("X-Fenix-User", "alice")
            .json(&json!({ "segment": 0, "count": 2 }))
            .send()
            .await
            .unwrap();
        assert_eq!(fill_resp.status(), StatusCode::ACCEPTED);
        let fill_text = fill_resp.text().await.unwrap();
        assert!(!fill_text.contains("super_secret_ak"));
        assert!(!fill_text.contains("super_secret_sk"));
        assert!(!fill_text.contains("secret-bucket-name"));

        tokio::time::sleep(std::time::Duration::from_millis(120)).await;

        let avail_resp = http
            .get(format!(
                "http://{api_addr}/api/cache/availability/{cache_token}"
            ))
            .header("X-Fenix-User", "alice")
            .send()
            .await
            .unwrap();
        assert_eq!(avail_resp.status(), StatusCode::OK);
        let avail_json: serde_json::Value = avail_resp.json().await.unwrap();
        assert_eq!(avail_json["fully_cached"], true);
        assert_eq!(avail_json["cached_segments"], 2);

        // Alice fetches segment 1 via Range -> X-Cache-Status: HIT.
        let seg_resp = http
            .get(format!(
                "http://{api_addr}/api/cache/segment/{cache_token}?segment=1"
            ))
            .header("X-Fenix-User", "alice")
            .send()
            .await
            .unwrap();
        assert_eq!(seg_resp.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(seg_resp.headers().get("X-Cache-Status").unwrap(), "HIT");
        let seg_bytes = seg_resp.bytes().await.unwrap();
        assert_eq!(seg_bytes.as_ref(), &payload[2048..4096]);

        // Spoofing ?user=alice without X-Fenix-User must NOT bypass isolation.
        let spoof_resp = http
            .get(format!(
                "http://{api_addr}/api/cache/availability/{cache_token}?user=alice"
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(spoof_resp.status(), StatusCode::NOT_FOUND);

        let spoof_bob_resp = http
            .get(format!(
                "http://{api_addr}/api/cache/availability/{cache_token}?user=alice"
            ))
            .header("X-Fenix-User", "bob")
            .send()
            .await
            .unwrap();
        assert_eq!(spoof_bob_resp.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn exit_clip_fill_and_hls_cache_enforce_user_isolation() {
        use axum::routing::{get, post, put};
        use tokio::net::TcpListener;
        use tokio::sync::RwLock;

        let payload: Vec<u8> = (0..200_000).map(|i| (i % 181) as u8).collect();
        let origin_payload = Arc::new(payload.clone());
        let hls_playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg0.ts\n#EXT-X-ENDLIST\n";
        let origin_app = axum::Router::new()
            .route(
                "/movie.mp4",
                get({
                    let p = origin_payload.clone();
                    move |headers: HeaderMap| {
                        let p = p.clone();
                        async move {
                            let total = p.len() as u64;
                            if let Some(rh) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
                                if let RangeParse::Single(r) = parse_range(Some(rh), total) {
                                    let slice = p[r.start as usize..=r.end as usize].to_vec();
                                    return Response::builder()
                                        .status(StatusCode::PARTIAL_CONTENT)
                                        .header(header::CONTENT_LENGTH, slice.len().to_string())
                                        .header(header::CONTENT_RANGE, format!("bytes {}-{}/{}", r.start, r.end, total))
                                        .body(Body::from(slice))
                                        .unwrap();
                                }
                            }
                            Response::builder()
                                .status(StatusCode::OK)
                                .header(header::CONTENT_LENGTH, total.to_string())
                                .body(Body::from((*p).clone()))
                                .unwrap()
                        }
                    }
                }),
            )
            .route(
                "/anime/master.m3u8",
                get(move || async move {
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")
                        .body(Body::from(hls_playlist))
                        .unwrap()
                }),
            )
            .route(
                "/anime/seg0.ts",
                get(|| async {
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, "video/mp2t")
                        .header(header::CONTENT_LENGTH, "1024")
                        .body(Body::from(vec![0x47u8; 1024]))
                        .unwrap()
                }),
            );
        let origin_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin_addr = origin_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(origin_listener, origin_app).await;
        });

        let r2_objs: Arc<RwLock<std::collections::HashMap<String, Vec<u8>>>> =
            Arc::new(RwLock::new(std::collections::HashMap::new()));
        let r2_app = axum::Router::new().route(
            "/{bucket}/{*key}",
            put({
                let objs = r2_objs.clone();
                move |Path((b, k)): Path<(String, String)>, body: Bytes| {
                    let objs = objs.clone();
                    async move {
                        objs.write().await.insert(format!("{b}/{k}"), body.to_vec());
                        StatusCode::OK
                    }
                }
            })
            .get({
                let objs = r2_objs.clone();
                move |Path((b, k)): Path<(String, String)>, headers: HeaderMap| {
                    let objs = objs.clone();
                    async move {
                        let map = objs.read().await;
                        let Some(data) = map.get(&format!("{b}/{k}")) else {
                            return StatusCode::NOT_FOUND.into_response();
                        };
                        let total = data.len() as u64;
                        if let Some(rh) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
                            if let RangeParse::Single(r) = parse_range(Some(rh), total) {
                                let slice = data[r.start as usize..=r.end as usize].to_vec();
                                return Response::builder()
                                    .status(StatusCode::PARTIAL_CONTENT)
                                    .header(header::CONTENT_LENGTH, slice.len().to_string())
                                    .header(header::CONTENT_RANGE, format!("bytes {}-{}/{}", r.start, r.end, total))
                                    .body(Body::from(slice))
                                    .unwrap();
                            }
                        }
                        Response::builder()
                            .status(StatusCode::OK)
                            .header(header::CONTENT_LENGTH, total.to_string())
                            .body(Body::from(data.clone()))
                            .unwrap()
                    }
                }
            }),
        );
        let r2_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let r2_addr = r2_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(r2_listener, r2_app).await;
        });

        let dir = std::env::temp_dir().join(format!(
            "fenix_api_clip_test_{}",
            crate::r2_cache::new_opaque_token()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = Arc::new(crate::db::Db::open(&dir.join("test.db")).unwrap());
        let http = reqwest::Client::new();
        let r2_cfg = crate::config::R2CacheConfig {
            enabled: true,
            endpoint: Some(format!("http://{r2_addr}")),
            bucket: Some("bkt".into()),
            region: "auto".into(),
            access_key_id: Some("ak".into()),
            secret_access_key: Some("sk".into()),
            key_prefix: "v1".into(),
            soft_limit_bytes: 9_900_000_000,
            segment_bytes: 65_536,
            ttl_secs: 3600,
            max_concurrent_fills: 2,
            fill_on_miss: true,
            request_timeout_ms: 5000,
        };
        let cfg = Arc::new(crate::config::Config {
            bind: "127.0.0.1:0".parse().unwrap(),
            api_key_hash: crate::config::sha256(b"0123456789abcdef0123456789abcdef"),
            data_dir: dir.clone(),
            db_path: dir.join("test.db"),
            session_db_path: dir.join("session.db"),
            api_id: None,
            api_hash: None,
            bot_username: "test".into(),
            stream_token_ttl_secs: 3600,
            catalog_max_bytes: 1024,
            max_concurrent_streams: 2,
            allowed_origins: vec![],
            allowed_ips: vec![],
            wyzie_api_key: None,
            wyzie_base_url: "https://sub.wyzie.io".into(),
            wyzie_timeout_ms: 1000,
            wyzie_cache_ttl_secs: 3600,
            r2: r2_cfg.clone(),
            anime: crate::config::AnimeConfig::default(),
            log_capacity: 100,
        });
        let ext_streams = crate::providers::ExtStore::default();
        let mp4_token = ext_streams
            .insert(crate::providers::ExtStream {
                url: format!("http://{origin_addr}/movie.mp4"),
                referer: None,
                origin: None,
                mime_type: "video/mp4".into(),
                is_hls: false,
                created_at: now_secs(),
            })
            .await;
        let hls_token = ext_streams
            .insert(crate::providers::ExtStream {
                url: format!("http://{origin_addr}/anime/master.m3u8"),
                referer: None,
                origin: None,
                mime_type: "application/vnd.apple.mpegurl".into(),
                is_hls: true,
                created_at: now_secs(),
            })
            .await;

        let r2_cache = crate::r2_cache::R2Cache::new(r2_cfg, db.clone(), http.clone());
        let state = AppState {
            cfg,
            db,
            tg: None,
            tg_error: None,
            stream_sem: Arc::new(tokio::sync::Semaphore::new(4)),
            http: http.clone(),
            ext_streams,
            subtitles: crate::subtitles::SubtitleStore::default(),
            r2_cache,
            hls_secret: [7u8; 32],
            logs: crate::logs::LogStore::new(50),
        };

        let alice = UserScope::from_raw(Some("alice"));
        let bob = UserScope::from_raw(Some("bob"));

        let mut mp4_streams = vec![StreamResponse {
            token: mp4_token.clone(),
            title: "Movie".into(),
            description: "".into(),
            quality: "FHD".into(),
            mime_type: "video/mp4".into(),
            size_bytes: payload.len() as u64,
            file_name: "movie.mp4".into(),
            playback_url: format!("/stream/ext/{mp4_token}"),
            subtitles_url: None,
            provider: None,
            kind: None,
            is_hls: false,
            subtitles: Vec::new(),
            skip_times: None,
            cache_token: None,
            cache_playback_url: None,
        }];
        attach_r2_cache_bindings(&state, &mut mp4_streams, &alice, MediaKind::Movie, 550, 0, 0)
            .await;
        let mp4_cache_token = mp4_streams[0].cache_token.clone().unwrap();
        let mp4_cache_url = mp4_streams[0].cache_playback_url.clone().unwrap();
        assert_eq!(mp4_cache_url, format!("/api/cache/segment/{mp4_cache_token}"));

        let mut hls_alice = vec![StreamResponse {
            token: hls_token.clone(),
            title: "Anime Ep 1".into(),
            description: "".into(),
            quality: "1080p".into(),
            mime_type: "application/vnd.apple.mpegurl".into(),
            size_bytes: 0,
            file_name: "ep1.m3u8".into(),
            playback_url: format!("/stream/hls/{hls_token}"),
            subtitles_url: None,
            provider: None,
            kind: None,
            is_hls: true,
            subtitles: Vec::new(),
            skip_times: None,
            cache_token: None,
            cache_playback_url: None,
        }];
        attach_r2_cache_bindings(&state, &mut hls_alice, &alice, MediaKind::AnimeSeries, 101, 1, 1)
            .await;
        assert!(hls_alice[0].cache_playback_url.is_none());

        let app = axum::Router::new()
            .route("/api/cache/availability/{token}", get(cache_availability))
            .route("/api/cache/segment/{token}", get(cache_segment).head(cache_segment))
            .route("/api/cache/fill/{token}", post(cache_fill))
            .route("/stream/hls/{token}", get(hls_stream_proxy))
            .with_state(state);
        let api_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api_addr = api_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(api_listener, app).await;
        });

        // 1. Alice exits at 50s of 100s -> creates 12s clip on R2.
        let fill_resp = http
            .post(format!("http://{api_addr}/api/cache/fill/{mp4_cache_token}"))
            .header("X-Fenix-User", "alice")
            .json(&json!({
                "position_seconds": 50.0,
                "duration_seconds": 100.0,
                "clip_duration_seconds": 12.0,
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(fill_resp.status(), StatusCode::ACCEPTED);
        let fill_json: serde_json::Value = fill_resp.json().await.unwrap();
        assert_eq!(fill_json["clip_start_seconds"], 50.0);
        assert_eq!(fill_json["clip_end_seconds"], 62.0);

        tokio::time::sleep(std::time::Duration::from_millis(120)).await;

        let avail_resp = http
            .get(format!("http://{api_addr}/api/cache/availability/{mp4_cache_token}"))
            .header("X-Fenix-User", "alice")
            .send()
            .await
            .unwrap();
        let avail_json: serde_json::Value = avail_resp.json().await.unwrap();
        assert!(avail_json["clip_id"].as_str().is_some());
        assert_eq!(avail_json["clip_start_seconds"], 50.0);

        // Hybrid endpoint serves R2 HIT at 50s (byte 100_000) and origin MISS at 0s (byte 0).
        let hit_resp = http
            .get(format!("http://{api_addr}{mp4_cache_url}"))
            .header("X-Fenix-User", "alice")
            .header(header::RANGE, "bytes=100000-101023")
            .send()
            .await
            .unwrap();
        assert_eq!(hit_resp.headers().get("X-Cache-Status").unwrap(), "HIT");
        assert_eq!(hit_resp.bytes().await.unwrap().as_ref(), &payload[100_000..101_024]);

        let miss_resp = http
            .get(format!("http://{api_addr}{mp4_cache_url}"))
            .header("X-Fenix-User", "alice")
            .header(header::RANGE, "bytes=0-1023")
            .send()
            .await
            .unwrap();
        assert_eq!(miss_resp.headers().get("X-Cache-Status").unwrap(), "MISS");
        assert_eq!(miss_resp.bytes().await.unwrap().as_ref(), &payload[0..1024]);

        // 2. HLS playlist rewriting and segment caching work and respect X-Fenix-User isolation.
        let m3u8_resp = http
            .get(format!("http://{api_addr}/stream/hls/{hls_token}"))
            .header("X-Fenix-User", "alice")
            .send()
            .await
            .unwrap();
        assert_eq!(m3u8_resp.status(), StatusCode::OK);
        let m3u8_body = m3u8_resp.text().await.unwrap();
        let seg_line = m3u8_body
            .lines()
            .find(|l| l.starts_with(&hls_token))
            .unwrap();

        let hls_miss = http
            .get(format!("http://{api_addr}/stream/hls/{seg_line}"))
            .header("X-Fenix-User", "alice")
            .send()
            .await
            .unwrap();
        assert_eq!(hls_miss.status(), StatusCode::OK);
        assert_eq!(hls_miss.headers().get("X-Cache-Status").unwrap(), "MISS");
        assert_eq!(hls_miss.bytes().await.unwrap().len(), 1024);

        tokio::time::sleep(std::time::Duration::from_millis(120)).await;

        let hls_hit = http
            .get(format!("http://{api_addr}/stream/hls/{seg_line}"))
            .header("X-Fenix-User", "alice")
            .send()
            .await
            .unwrap();
        assert_eq!(hls_hit.headers().get("X-Cache-Status").unwrap(), "HIT");

        // Bob has not cached this HLS segment under his own user scope -> MISS, not Alice's HIT!
        let _ = bob;
        let hls_bob = http
            .get(format!("http://{api_addr}/stream/hls/{seg_line}"))
            .header("X-Fenix-User", "bob")
            .send()
            .await
            .unwrap();
        assert_eq!(hls_bob.headers().get("X-Cache-Status").unwrap(), "MISS");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn generic_content_routes_validate_ids_types_units_and_future_kinds() {
        use axum::routing::get;
        use std::collections::BTreeMap;
        use tokio::net::TcpListener;

        let dir = std::env::temp_dir().join(format!(
            "fenix_api_content_test_{}",
            crate::r2_cache::new_opaque_token()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = Arc::new(crate::db::Db::open(&dir.join("test.db")).unwrap());
        let mut mv = BTreeMap::new();
        mv.insert("16".to_string(), vec![550]);
        let mut tv = BTreeMap::new();
        tv.insert("14".to_string(), vec![1396]);
        db.replace_catalog(&mv, &tv, Some("2026-12-22")).unwrap();

        let http = reqwest::Client::new();
        let cfg = Arc::new(crate::config::Config {
            bind: "127.0.0.1:0".parse().unwrap(),
            api_key_hash: crate::config::sha256(b"0123456789abcdef0123456789abcdef"),
            data_dir: dir.clone(),
            db_path: dir.join("test.db"),
            session_db_path: dir.join("session.db"),
            api_id: None,
            api_hash: None,
            bot_username: "test".into(),
            stream_token_ttl_secs: 3600,
            catalog_max_bytes: 1024,
            max_concurrent_streams: 2,
            allowed_origins: vec![],
            allowed_ips: vec![],
            wyzie_api_key: None,
            wyzie_base_url: "https://sub.wyzie.io".into(),
            wyzie_timeout_ms: 1000,
            wyzie_cache_ttl_secs: 3600,
            r2: crate::config::R2CacheConfig::default(),
            anime: crate::config::AnimeConfig::default(),
            log_capacity: 50,
        });
        let state = AppState {
            cfg,
            db,
            tg: None,
            tg_error: None,
            stream_sem: Arc::new(tokio::sync::Semaphore::new(2)),
            http: http.clone(),
            ext_streams: crate::providers::ExtStore::default(),
            subtitles: crate::subtitles::SubtitleStore::default(),
            r2_cache: crate::r2_cache::R2Cache::new(
                crate::config::R2CacheConfig::default(),
                Arc::new(crate::db::Db::open(&dir.join("r2.db")).unwrap()),
                http.clone(),
            ),
            hls_secret: [2u8; 32],
            logs: crate::logs::LogStore::new(50),
        };

        let app = axum::Router::new()
            .route("/api/content/{kind}/{id}", get(content_get))
            .route("/api/content/{kind}/{id}/streams", get(content_streams))
            .route("/api/content/{kind}/{id}/seasons", get(content_seasons))
            .route("/api/movies/{tmdb_id}/streams", get(movie_streams))
            .with_state(state);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let movie_sqid = encode_content_id(ContentKind::Movie, 550).unwrap();
        let series_sqid = encode_content_id(ContentKind::Series, 1396).unwrap();
        let anime_sqid = encode_content_id(ContentKind::AnimeSeries, 37854).unwrap();
        let course_sqid = encode_content_id(ContentKind::Course, 10).unwrap();

        // 1. Semantic detail lookup with slug-sqid
        let resp = http
            .get(format!(
                "http://{addr}/api/content/filmes/clube-da-luta-{movie_sqid}"
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body: serde_json::Value = resp.json().await.unwrap();
        assert_eq!(body["id"], movie_sqid);
        assert_eq!(body["raw_id"], 550);
        assert_eq!(body["content_type"], "filmes");
        assert_eq!(body["in_catalog"], true);

        // 2. Legacy numeric id resolves via same generic endpoint
        let legacy = http
            .get(format!("http://{addr}/api/content/series/1396"))
            .send()
            .await
            .unwrap();
        assert_eq!(legacy.status(), StatusCode::OK);
        let legacy_json: serde_json::Value = legacy.json().await.unwrap();
        assert_eq!(legacy_json["id"], series_sqid);
        assert_eq!(legacy_json["in_catalog"], true);

        // 3. Mismatched type (series sqid under /filmes) -> 404
        let mismatch = http
            .get(format!("http://{addr}/api/content/filmes/{series_sqid}"))
            .send()
            .await
            .unwrap();
        assert_eq!(mismatch.status(), StatusCode::NOT_FOUND);

        // 4. Invalid IDs -> 400 (no panic)
        for bad_id in ["0", "abc", "invalid!!", "-12", "slug-bad!"] {
            let bad = http
                .get(format!("http://{addr}/api/content/filmes/{bad_id}"))
                .send()
                .await
                .unwrap();
            assert_eq!(bad.status(), StatusCode::BAD_REQUEST, "for id {bad_id}");
        }

        // 5. Unknown content kind -> 404
        let unknown = http
            .get(format!("http://{addr}/api/content/desconhecido/{movie_sqid}"))
            .send()
            .await
            .unwrap();
        assert_eq!(unknown.status(), StatusCode::NOT_FOUND);

        // 6. Future unimplemented types -> 501 content_type_not_implemented
        let future = http
            .get(format!("http://{addr}/api/content/cursos/{course_sqid}"))
            .send()
            .await
            .unwrap();
        assert_eq!(future.status(), StatusCode::NOT_IMPLEMENTED);
        let future_json: serde_json::Value = future.json().await.unwrap();
        assert_eq!(future_json["error"], "content_type_not_implemented");

        // 7. Invalid season/episode params -> 400
        let bad_ep = http
            .get(format!(
                "http://{addr}/api/content/series/{series_sqid}/streams?season=1&episode=0"
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_ep.status(), StatusCode::BAD_REQUEST);

        let bad_anime_ep = http
            .get(format!(
                "http://{addr}/api/content/animes/{anime_sqid}/streams?season=-2&episode=1"
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_anime_ep.status(), StatusCode::BAD_REQUEST);

        // 8. Seasons on non-episodic movie -> 400
        let movie_seasons = http
            .get(format!("http://{addr}/api/content/filmes/{movie_sqid}/seasons"))
            .send()
            .await
            .unwrap();
        assert_eq!(movie_seasons.status(), StatusCode::BAD_REQUEST);

        // 9. Legacy /api/movies/{sqid}/streams rejects series sqid with 404
        let legacy_mismatch = http
            .get(format!("http://{addr}/api/movies/{series_sqid}/streams"))
            .send()
            .await
            .unwrap();
        assert_eq!(legacy_mismatch.status(), StatusCode::NOT_FOUND);

        let _ = std::fs::remove_dir_all(&dir);
    }
}

// ---------------- Profile management & per-profile data ----------------

fn profile_user(headers: &HeaderMap) -> String {
    headers
        .get("x-fenix-user")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_default()
}

fn profile_owned(state: &AppState, headers: &HeaderMap, profile_id: &str) -> Result<(), AppError> {
    let user = profile_user(headers);
    if user.is_empty() {
        return Err(AppError::Unauthorized);
    }
    if state.db.get_profile(&user, profile_id)?.is_none() {
        return Err(AppError::NotFound);
    }
    Ok(())
}

#[derive(Deserialize, Default)]
pub struct ProfileCreateBody {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    avatar: Option<String>,
}

#[derive(Deserialize, Default)]
pub struct ProfilePatchBody {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    avatar: Option<String>,
}

#[derive(Deserialize, Default)]
pub struct ProfileWatchBody {
    #[serde(rename = "type", default)]
    media_type: Option<String>,
    #[serde(default)]
    tmdb_id: Option<i64>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    poster_url: Option<String>,
    #[serde(default)]
    backdrop_url: Option<String>,
    #[serde(default)]
    logo_url: Option<String>,
    #[serde(default)]
    year: Option<String>,
    #[serde(default)]
    progress: Option<f64>,
    #[serde(default)]
    position_seconds: Option<i64>,
    #[serde(default)]
    duration_seconds: Option<i64>,
    #[serde(default)]
    season: Option<i32>,
    #[serde(default)]
    episode: Option<i32>,
    #[serde(default)]
    episode_label: Option<String>,
    #[serde(default)]
    stream_id: Option<String>,
    #[serde(default)]
    is_anime: Option<bool>,
}

#[derive(Deserialize, Default)]
pub struct ProfileListBody {
    #[serde(rename = "type", default)]
    media_type: Option<String>,
    #[serde(default)]
    tmdb_id: Option<i64>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    poster_url: Option<String>,
    #[serde(default)]
    backdrop_url: Option<String>,
    #[serde(default)]
    logo_url: Option<String>,
    #[serde(default)]
    year: Option<String>,
    #[serde(default)]
    is_anime: Option<bool>,
}

#[derive(Deserialize, Default)]
pub struct ProfileRatingBody {
    #[serde(rename = "type", default)]
    media_type: Option<String>,
    #[serde(default)]
    tmdb_id: Option<i64>,
    #[serde(default)]
    rating: Option<String>,
}

#[derive(Deserialize, Default)]
pub struct ProfileDownloadBody {
    #[serde(rename = "type", default)]
    media_type: Option<String>,
    #[serde(default)]
    tmdb_id: Option<i64>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    season: Option<i32>,
    #[serde(default)]
    episode: Option<i32>,
    #[serde(default)]
    file_name: Option<String>,
    #[serde(default)]
    size_bytes: Option<u64>,
    #[serde(default)]
    status: Option<String>,
}

pub async fn profiles_list(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<serde_json::Value>, AppError> {
    let user = profile_user(&headers);
    if user.is_empty() { return Err(AppError::Unauthorized); }
    let items = state.db.list_profiles(&user)?;
    let json_items: Vec<_> = items.into_iter().map(|p| json!({
        "id": p.id, "name": p.name, "avatar": p.avatar,
        "created_at": p.created_at, "updated_at": p.updated_at,
    })).collect();
    Ok(Json(json!({ "profiles": json_items })))
}

pub async fn profiles_create(State(state): State<AppState>, headers: HeaderMap, Json(body): Json<ProfileCreateBody>) -> Result<Json<serde_json::Value>, AppError> {
    let user = profile_user(&headers);
    if user.is_empty() { return Err(AppError::Unauthorized); }
    let name = body.name.unwrap_or_else(|| "Perfil".to_string());
    let name = name.trim();
    if name.is_empty() { return Err(AppError::BadRequest("name required".into())); }
    let avatar = body.avatar.as_deref();
    let p = state.db.create_profile(&user, name, avatar)?;
    Ok(Json(json!({ "profile": { "id": p.id, "name": p.name, "avatar": p.avatar } })))
}

pub async fn profiles_get(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Result<Json<serde_json::Value>, AppError> {
    let user = profile_user(&headers);
    if user.is_empty() { return Err(AppError::Unauthorized); }
    let p = state.db.get_profile(&user, &id)?.ok_or(AppError::NotFound)?;
    Ok(Json(json!({ "profile": { "id": p.id, "name": p.name, "avatar": p.avatar, "created_at": p.created_at, "updated_at": p.updated_at } })))
}

pub async fn profiles_patch(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, Json(body): Json<ProfilePatchBody>) -> Result<Json<serde_json::Value>, AppError> {
    let user = profile_user(&headers);
    if user.is_empty() { return Err(AppError::Unauthorized); }
    let ok = state.db.update_profile(&user, &id, body.name.as_deref(), body.avatar.as_deref())?;
    if !ok { return Err(AppError::NotFound); }
    Ok(Json(json!({ "ok": true })))
}

pub async fn profiles_delete(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Result<Json<serde_json::Value>, AppError> {
    let user = profile_user(&headers);
    if user.is_empty() { return Err(AppError::Unauthorized); }
    let n = state.db.delete_profile(&user, &id)?;
    if n == 0 { return Err(AppError::NotFound); }
    Ok(Json(json!({ "ok": true })))
}

pub async fn profile_history_get(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Result<Json<serde_json::Value>, AppError> {
    profile_owned(&state, &headers, &id)?;
    let items = state.db.profile_history_list(&id, 50)?;
    let json_items: Vec<_> = items.into_iter().map(|e| json!({
        "media_type": e.media_type, "tmdb_id": e.tmdb_id, "title": e.title,
        "poster_url": e.poster_url, "backdrop_url": e.backdrop_url, "logo_url": e.logo_url,
        "year": e.year, "progress": e.progress, "position_seconds": e.position_seconds,
        "duration_seconds": e.duration_seconds, "season": e.season, "episode": e.episode,
        "episode_label": e.episode_label, "stream_id": e.stream_id, "is_anime": e.is_anime,
        "watched_at": e.watched_at,
    })).collect();
    Ok(Json(json!({ "items": json_items })))
}

pub async fn profile_history_post(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, Json(body): Json<ProfileWatchBody>) -> Result<Json<serde_json::Value>, AppError> {
    profile_owned(&state, &headers, &id)?;
    let mt = body.media_type.unwrap_or_else(|| "movie".to_string());
    let tmdb_id = body.tmdb_id.unwrap_or(0);
    if tmdb_id <= 0 { return Err(AppError::BadRequest("tmdb_id required".into())); }
    let entry = crate::db::ProfileWatchEntry {
        media_type: mt,
        tmdb_id,
        title: body.title.unwrap_or_default(),
        poster_url: body.poster_url,
        backdrop_url: body.backdrop_url,
        logo_url: body.logo_url,
        year: body.year,
        progress: body.progress.unwrap_or(0.0),
        position_seconds: body.position_seconds,
        duration_seconds: body.duration_seconds,
        season: body.season,
        episode: body.episode,
        episode_label: body.episode_label,
        stream_id: body.stream_id,
        is_anime: body.is_anime.unwrap_or(false),
        watched_at: 0,
    };
    state.db.profile_history_upsert(&id, &entry)?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn profile_history_delete(State(state): State<AppState>, Path((id, media_type, tmdb_id)): Path<(String, String, i64)>, headers: HeaderMap) -> Result<Json<serde_json::Value>, AppError> {
    profile_owned(&state, &headers, &id)?;
    state.db.profile_history_remove(&id, &media_type, tmdb_id)?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn profile_list_get(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Result<Json<serde_json::Value>, AppError> {
    profile_owned(&state, &headers, &id)?;
    let items = state.db.profile_list_all(&id)?;
    let json_items: Vec<_> = items.into_iter().map(|e| json!({
        "media_type": e.media_type, "tmdb_id": e.tmdb_id, "title": e.title,
        "poster_url": e.poster_url, "backdrop_url": e.backdrop_url, "logo_url": e.logo_url,
        "year": e.year, "is_anime": e.is_anime, "added_at": e.added_at,
    })).collect();
    Ok(Json(json!({ "items": json_items })))
}

pub async fn profile_list_post(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, Json(body): Json<ProfileListBody>) -> Result<Json<serde_json::Value>, AppError> {
    profile_owned(&state, &headers, &id)?;
    let mt = body.media_type.unwrap_or_else(|| "movie".to_string());
    let tmdb_id = body.tmdb_id.unwrap_or(0);
    if tmdb_id <= 0 { return Err(AppError::BadRequest("tmdb_id required".into())); }
    let entry = crate::db::ProfileListEntry {
        media_type: mt,
        tmdb_id,
        title: body.title.unwrap_or_default(),
        poster_url: body.poster_url,
        backdrop_url: body.backdrop_url,
        logo_url: body.logo_url,
        year: body.year,
        is_anime: body.is_anime.unwrap_or(false),
        added_at: 0,
    };
    state.db.profile_list_add(&id, &entry)?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn profile_list_delete(State(state): State<AppState>, Path((id, media_type, tmdb_id)): Path<(String, String, i64)>, headers: HeaderMap) -> Result<Json<serde_json::Value>, AppError> {
    profile_owned(&state, &headers, &id)?;
    state.db.profile_list_remove(&id, &media_type, tmdb_id)?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn profile_rating_post(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, Json(body): Json<ProfileRatingBody>) -> Result<Json<serde_json::Value>, AppError> {
    profile_owned(&state, &headers, &id)?;
    let mt = body.media_type.unwrap_or_else(|| "movie".to_string());
    let tmdb_id = body.tmdb_id.unwrap_or(0);
    if tmdb_id <= 0 { return Err(AppError::BadRequest("tmdb_id required".into())); }
    let rating = body.rating.unwrap_or_default();
    if rating.is_empty() { return Err(AppError::BadRequest("rating required".into())); }
    state.db.profile_rating_set(&id, &mt, tmdb_id, &rating)?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn profile_rating_get(State(state): State<AppState>, Path((id, media_type, tmdb_id)): Path<(String, String, i64)>, headers: HeaderMap) -> Result<Json<serde_json::Value>, AppError> {
    profile_owned(&state, &headers, &id)?;
    let r = state.db.profile_rating_get(&id, &media_type, tmdb_id)?;
    Ok(Json(json!({ "rating": r })))
}

pub async fn profile_downloads_get(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Result<Json<serde_json::Value>, AppError> {
    profile_owned(&state, &headers, &id)?;
    let items = state.db.profile_downloads_list(&id, 100)?;
    let json_items: Vec<_> = items.into_iter().map(|d| json!({
        "id": d.id, "media_type": d.media_type, "tmdb_id": d.tmdb_id, "title": d.title,
        "season": d.season, "episode": d.episode, "file_name": d.file_name,
        "size_bytes": d.size_bytes, "status": d.status, "created_at": d.created_at,
        "completed_at": d.completed_at,
    })).collect();
    Ok(Json(json!({ "downloads": json_items })))
}

pub async fn profile_downloads_post(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, Json(body): Json<ProfileDownloadBody>) -> Result<Json<serde_json::Value>, AppError> {
    profile_owned(&state, &headers, &id)?;
    let mt = body.media_type.unwrap_or_else(|| "movie".to_string());
    let tmdb_id = body.tmdb_id.unwrap_or(0);
    if tmdb_id <= 0 { return Err(AppError::BadRequest("tmdb_id required".into())); }
    let download = crate::db::ProfileDownload {
        id: format!("dl_{}", hex::encode(rand::random::<[u8; 8]>())),
        profile_id: id.clone(),
        media_type: mt,
        tmdb_id,
        title: body.title.unwrap_or_default(),
        season: body.season,
        episode: body.episode,
        file_name: body.file_name,
        size_bytes: body.size_bytes.unwrap_or(0),
        status: body.status.unwrap_or_else(|| "requested".to_string()),
        created_at: 0,
        completed_at: None,
    };
    state.db.profile_download_log(&download)?;
    Ok(Json(json!({ "ok": true, "id": download.id })))
}
