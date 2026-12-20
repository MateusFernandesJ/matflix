mod api;
mod auth;
mod catalog;
mod config;
mod db;
mod error;
mod range;
mod selection;
mod telegram;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::routing::{get, post};
use axum::Router;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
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
}

/// CORS is intentionally opt-in. The API key is sent by browsers, so wildcard
/// origins would allow any hostile page to use a key stored in the browser.
async fn cors(State(state): State<AppState>, request: Request, next: Next) -> Response {
    let allowed = state.cfg.allowed_origin.as_deref();
    let origin = request
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let allow = allowed.zip(origin.as_deref()).is_some_and(|(expected, actual)| expected == actual);
    let is_preflight = request.method() == Method::OPTIONS;
    let mut response = if is_preflight {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(request).await
    };
    if allow {
        let headers = response.headers_mut();
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.unwrap().parse().unwrap());
        headers.insert(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, POST, HEAD".parse().unwrap());
        headers.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, "authorization, content-type".parse().unwrap());
        headers.insert(header::ACCESS_CONTROL_MAX_AGE, "3600".parse().unwrap());
        headers.insert(header::VARY, "Origin".parse().unwrap());
    }
    response
}

/// Global IP filter: only the configured client IP (from X-Forwarded-For when
/// behind ngrok, else the direct connection IP) may reach any route.
async fn ip_filter(State(state): State<AppState>, request: Request, next: Next) -> Response {
    let allowed_ips = state.cfg.allowed_ips.clone();
    let forwarded = request
        .headers()
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok());
    let client_ip = if let Some(f) = forwarded {
        f.split(',').next().unwrap_or("").trim().to_string()
    } else {
        request
            .extensions()
            .get::<ConnectInfo<std::net::SocketAddr>>()
            .map(|c| c.0.ip().to_string())
            .unwrap_or_default()
    };
    if !allowed_ips.iter().any(|ip| ip == &client_ip) {
        tracing::warn!(client_ip = %client_ip, allowed = ?allowed_ips, "blocked by ip filter");
        return StatusCode::FORBIDDEN.into_response();
    }
    next.run(request).await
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
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("fenixplayer=info,grammers_client=warn,grammers_mtsender=warn")),
        )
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

    let state = AppState {
        cfg: cfg.clone(),
        db: db.clone(),
        tg,
        tg_error,
        stream_sem: Arc::new(Semaphore::new(cfg.max_concurrent_streams)),
    };

    // Periodic cleanup of expired stream selections.
    {
        let db = db.clone();
        let ttl = cfg.stream_token_ttl_secs;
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
            }
        });
    }

    let protected = Router::new()
        .route("/catalog", get(api::catalog_get))
        .route("/catalog/sync", post(api::catalog_sync))
        .route("/search", get(api::search))
        .route("/movies/{tmdb_id}/streams", get(api::movie_streams))
        .route(
            "/series/{series_id}/streams/{season}/{episode}",
            get(api::episode_streams),
        )
        .route("/series/{series_id}/seasons", get(api::series_seasons))
        .route("/seasons/{season_id}/episodes", get(api::season_episodes))
        .route("/series/{series_id}/next", get(api::series_next))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth::require_auth,
        ));

    let app = Router::new()
        .route("/health", get(api::health))
        .nest("/api", protected)
        .route("/stream/{token}", get(api::stream_proxy).head(api::stream_proxy))
        .fallback(api::not_found)
        .layer(axum::middleware::from_fn_with_state(state.clone(), cors))
        .layer(axum::middleware::from_fn_with_state(state.clone(), ip_filter))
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
