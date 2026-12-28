mod api;
mod auth;
mod catalog;
mod config;
mod content;
mod db;
mod error;
mod id;
mod logs;
mod providers;
mod r2_cache;
mod range;
mod selection;
mod subtitles;
mod telegram;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Request, State};
use axum::http::{header, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, patch};
use axum::Router;
use tokio::net::TcpListener;
use tokio::sync::Semaphore;
use tracing_subscriber::EnvFilter;

use crate::config::Config;
use crate::db::Db;

#[derive(Clone)]
pub struct AppState {
    pub cfg: Arc<Config>,
    pub db: Arc<Db>,
    pub tg: Option<Arc<telegram::Telegram>>,
    pub tg_error: Option<String>,
    pub stream_sem: Arc<Semaphore>,
    pub http: reqwest::Client,
    pub ext_streams: providers::ExtStore,
    pub subtitles: subtitles::SubtitleStore,
    pub r2_cache: r2_cache::R2Cache,
    pub hls_secret: [u8; 32],
    pub logs: logs::LogStore,
}

/// CORS is intentionally opt-in. The API key is sent by browsers, so wildcard
/// origins would allow any hostile page to use a key stored in the browser.
async fn cors(State(state): State<AppState>, request: Request, next: Next) -> Response {
    let allowed = &state.cfg.allowed_origins;
    let origin = request
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let allow = origin
        .as_deref()
        .is_some_and(|actual| allowed.iter().any(|expected| expected == actual));
    let is_preflight = request.method() == Method::OPTIONS;
    let mut response = if is_preflight {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(request).await
    };
    if allow {
        let headers = response.headers_mut();
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_ORIGIN,
            origin.unwrap().parse().unwrap(),
        );
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            "GET, POST, HEAD".parse().unwrap(),
        );
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            "authorization, content-type, range, x-fenix-user, ngrok-skip-browser-warning"
                .parse()
                .unwrap(),
        );
        headers.insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            "content-range, accept-ranges, content-length, x-cache-status"
                .parse()
                .unwrap(),
        );
        headers.insert(header::ACCESS_CONTROL_MAX_AGE, "3600".parse().unwrap());
        headers.insert(header::VARY, "Origin".parse().unwrap());
    }
    response
}

#[tokio::main]
async fn main() {
    if let Err(e) = run().await {
        eprintln!("fatal: {e}");
        std::process::exit(1);
    }
}

async fn run() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| {
            EnvFilter::new("fenixplayer=info,grammers_client=warn,grammers_mtsender=warn")
        }))
        .with_target(false)
        .init();

    let args: Vec<String> = std::env::args().collect();
    let cmd = args.get(1).map(String::as_str).unwrap_or("serve");
    match cmd {
        "login" => {
            let api_id: i32 = std::env::var("TELEGRAM_API_ID")?.trim().parse()?;
            let api_hash = std::env::var("TELEGRAM_API_HASH")?;
            let data_dir = PathBuf::from(
                std::env::var("FENIX_DATA_DIR").unwrap_or_else(|_| "/var/lib/fenixplayer".into()),
            );
            let session = data_dir.join("telegram-session.db");
            telegram::login_cli(api_id, &api_hash, &session).await?;
        }
        "status" => {
            let cfg = Config::from_env()?;
            println!("telegram_configured: {}", cfg.telegram_configured());
            println!("session_file_exists: {}", cfg.session_db_path.exists());
            if cfg.telegram_configured() {
                match telegram::Telegram::connect(
                    cfg.api_id.unwrap(),
                    &cfg.session_db_path,
                    &cfg.bot_username,
                )
                .await
                {
                    Ok(_) => println!("telegram_authorized: true"),
                    Err(e) => println!("telegram_authorized: false ({e:?})"),
                }
            }
        }
        "serve" => serve().await?,
        other => anyhow::bail!("unknown command `{other}` (use: serve | login | status)"),
    }
    Ok(())
}

async fn serve() -> anyhow::Result<()> {
    let cfg = Arc::new(Config::from_env()?);

    // Connect Telegram first: grammers/libsql must initialize its SQLite
    // (sqlite3_config(SERIALIZED)) before rusqlite opens any connection,
    // otherwise libsql aborts with SQLITE_MISUSE.
    let (tg, tg_error) = if cfg.telegram_configured() {
        match telegram::Telegram::connect(
            cfg.api_id.unwrap(),
            &cfg.session_db_path,
            &cfg.bot_username,
        )
        .await
        {
            Ok(t) => (Some(Arc::new(t)), None),
            Err(e) => {
                tracing::warn!("telegram unavailable, starting degraded: {e:?}");
                (None, Some(format!("{e:?}")))
            }
        }
    } else {
        (
            None,
            Some("TELEGRAM_API_ID/TELEGRAM_API_HASH not configured".to_string()),
        )
    };

    let db = Arc::new(Db::open(&cfg.db_path)?);

    let mut hls_secret = [0u8; 32];
    rand::RngCore::fill_bytes(&mut rand::rng(), &mut hls_secret);
    let http = providers::build_http_client()?;
    let ext_streams = providers::ExtStore::default();
    let subtitles = subtitles::SubtitleStore::default();
    let r2_cache = r2_cache::R2Cache::new(cfg.r2.clone(), db.clone(), http.clone());
    let logs = logs::LogStore::new(cfg.log_capacity);
    logs.info("server_started", None, Some(&format!("bind={}", cfg.bind)));

    let state = AppState {
        cfg: cfg.clone(),
        db: db.clone(),
        tg,
        tg_error,
        stream_sem: Arc::new(Semaphore::new(cfg.max_concurrent_streams)),
        http,
        ext_streams: ext_streams.clone(),
        subtitles: subtitles.clone(),
        r2_cache: r2_cache.clone(),
        hls_secret,
        logs,
    };

    // Periodic cleanup of expired stream selections and R2 cache entries.
    {
        let db = db.clone();
        let ext = ext_streams.clone();
        let subs = subtitles.clone();
        let r2 = r2_cache.clone();
        let ttl = cfg.stream_token_ttl_secs;
        let sub_ttl = cfg.wyzie_cache_ttl_secs;
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(600));
            loop {
                tick.tick().await;
                let before = selection::now_secs() as i64 - ttl;
                if let Ok(n) = db.delete_expired_selections(before) {
                    if n > 0 {
                        tracing::info!("removed {n} expired stream selections");
                    }
                }
                let removed_ext = ext.cleanup(3600).await;
                if removed_ext > 0 {
                    tracing::info!("removed {removed_ext} expired external streams");
                }
                let removed_subs = subs.cleanup(sub_ttl).await;
                if removed_subs > 0 {
                    tracing::info!("removed {removed_subs} expired subtitle tracks");
                }
                if r2.is_enabled() {
                    let _ = r2.cleanup_expired().await;
                    let _ = r2.enforce_soft_limit(None).await;
                }
            }
        });
    }

    let protected = Router::new()
        .route("/catalog", get(api::catalog_get))
        .route("/catalog/sync", post(api::catalog_sync))
        .route("/search", get(api::search))
        .route("/content/{kind}/{id}", get(api::content_get))
        .route("/content/{kind}/{id}/streams", get(api::content_streams))
        .route("/content/{kind}/{id}/subtitles", get(api::content_subtitles))
        .route("/content/{kind}/{id}/seasons", get(api::content_seasons))
        .route("/movies/{tmdb_id}/streams", get(api::movie_streams))
        .route("/movies/{tmdb_id}/subtitles", get(api::movie_subtitles))
        .route(
            "/series/{series_id}/streams/{season}/{episode}",
            get(api::episode_streams),
        )
        .route(
            "/series/{series_id}/subtitles/{season}/{episode}",
            get(api::episode_subtitles),
        )
        .route("/subtitles/file/{token}", get(api::subtitle_file))
        .route(
            "/anime/movies/{tmdb_id}/streams",
            get(api::anime_movie_streams),
        )
        .route(
            "/anime/series/{series_id}/streams/{season}/{episode}",
            get(api::anime_episode_streams),
        )
        .route("/anime/resolve", get(api::anime_resolve))
        .route(
            "/anime/skip-times/{mal_id}/{episode}",
            get(api::anime_skip_times),
        )
        .route("/admin/logs", get(api::admin_logs))
        .route("/series/{series_id}/seasons", get(api::series_seasons))
        .route("/seasons/{season_id}/episodes", get(api::season_episodes))
        .route("/series/{series_id}/next", get(api::series_next))
        .route("/cache/availability/{token}", get(api::cache_availability))
        .route(
            "/cache/segment/{token}",
            get(api::cache_segment).head(api::cache_segment),
        )
        .route("/cache/fill/{token}", post(api::cache_fill))
        // Minha Lista endpoints
        .route("/my-list", get(api::my_list_get))
        .route("/my-list/{type}", get(api::my_list_get_by_type))
        .route("/my-list/add", post(api::my_list_add))
        .route("/my-list/remove", post(api::my_list_remove))
        // /my-list/check removed (not implemented)
        // Profiles
        .route("/profiles", get(api::profiles_list).post(api::profiles_create))
        .route("/profiles/{id}", get(api::profiles_get).patch(api::profiles_patch).delete(api::profiles_delete))
        .route("/profiles/{id}/history", get(api::profile_history_get).post(api::profile_history_post))
        .route("/profiles/{id}/history/{media_type}/{tmdb_id}", delete(api::profile_history_delete))
        .route("/profiles/{id}/list", get(api::profile_list_get).post(api::profile_list_post))
        .route("/profiles/{id}/list/{media_type}/{tmdb_id}", delete(api::profile_list_delete))
        .route("/profiles/{id}/rating", post(api::profile_rating_post))
        .route("/profiles/{id}/rating/{media_type}/{tmdb_id}", get(api::profile_rating_get))
        .route("/profiles/{id}/downloads", get(api::profile_downloads_get).post(api::profile_downloads_post))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth::require_auth,
        ));

    let app = Router::new()
        .route("/health", get(api::health))
        .nest("/api", protected)
        .route(
            "/stream/ext/{token}",
            get(api::ext_stream_proxy).head(api::ext_stream_proxy),
        )
        .route(
            "/stream/hls/{token}",
            get(api::hls_stream_proxy).head(api::hls_stream_proxy),
        )
        .route(
            "/stream/vtt/{token}",
            get(api::vtt_stream_proxy).head(api::vtt_stream_proxy),
        )
        .route(
            "/stream/{token}",
            get(api::stream_proxy).head(api::stream_proxy),
        )
        .fallback(api::not_found)
        .layer(axum::middleware::from_fn_with_state(state.clone(), cors))
        .with_state(state.clone());

    let listener = TcpListener::bind(cfg.bind).await?;
    tracing::info!(bind = %cfg.bind, "fenixplayer listening");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await?;
    Ok(())
}
