use anyhow::{bail, Context, Result};
use sha2::{Digest, Sha256};
use std::net::SocketAddr;
use std::path::PathBuf;

/// Runtime configuration. Secrets come only from environment variables.
/// The API key itself is never logged; only its SHA-256 is kept in memory.
#[derive(Clone)]
pub struct Config {
    pub bind: SocketAddr,
    pub api_key_hash: [u8; 32],
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    pub session_db_path: PathBuf,
    pub api_id: Option<i32>,
    pub api_hash: Option<String>,
    pub bot_username: String,
    pub stream_token_ttl_secs: i64,
    pub catalog_max_bytes: u64,
    pub max_concurrent_streams: usize,
    pub allowed_origins: Vec<String>,
    pub allowed_ips: Vec<String>,
    pub wyzie_api_key: Option<String>,
    pub wyzie_base_url: String,
    pub wyzie_timeout_ms: u64,
    pub wyzie_cache_ttl_secs: u64,
    pub anime: AnimeConfig,
    pub log_capacity: usize,
}

/// Anime provider configuration. All endpoints can be overridden on the VPS
/// through environment variables; no secret is stored here.
#[derive(Clone, Debug)]
pub struct AnimeConfig {
    pub hianime_base: String,
    pub allanime_api: String,
    pub allanime_clock_host: String,
    pub allanime_referer: String,
    pub allanime_episode_hash: String,
    pub aniskip_base: String,
    /// Ordered provider fallback list, e.g. `hianime,allanime,miruro`.
    pub providers: Vec<String>,
}

impl Default for AnimeConfig {
    fn default() -> Self {
        Self {
            hianime_base: "https://hianime.fm".into(),
            allanime_api: "https://api.allanime.day/api".into(),
            allanime_clock_host: "https://allanime.day".into(),
            allanime_referer: "https://youtu-chan.com/".into(),
            allanime_episode_hash:
                "d405d0edd690624b66baba3068e0edc3ac90f1597d898a1ec8db4e5c43c00fec".into(),
            aniskip_base: "https://api.aniskip.com".into(),
            providers: vec!["hianime".into(), "allanime".into(), "miruro".into()],
        }
    }
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize().into()
}

impl Config {
    pub fn from_env() -> Result<Self> {
        let data_dir = PathBuf::from(env_or("FENIX_DATA_DIR", "/var/lib/fenixplayer"));
        let bind: SocketAddr = env_or("FENIX_BIND", "127.0.0.1:8090")
            .parse()
            .context("FENIX_BIND must be ip:port")?;

        let api_key = std::env::var("FENIX_API_KEY").unwrap_or_default();
        if api_key.len() < 32 {
            bail!("FENIX_API_KEY is missing or shorter than 32 characters");
        }
        let api_key_hash = sha256(api_key.as_bytes());

        let api_id = std::env::var("TELEGRAM_API_ID")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(|v| v.trim().parse::<i32>())
            .transpose()
            .context("TELEGRAM_API_ID must be an integer")?;
        let api_hash = std::env::var("TELEGRAM_API_HASH")
            .ok()
            .filter(|v| !v.trim().is_empty());
        if api_id.is_some() != api_hash.is_some() {
            bail!("TELEGRAM_API_ID and TELEGRAM_API_HASH must be set together");
        }

        Ok(Self {
            bind,
            api_key_hash,
            db_path: data_dir.join("fenixplayer.db"),
            session_db_path: data_dir.join("telegram-session.db"),
            data_dir,
            api_id,
            api_hash,
            bot_username: env_or("TELEGRAM_BOT_USERNAME", "fenixplayerbot")
                .trim_start_matches('@')
                .to_string(),
            stream_token_ttl_secs: env_or("FENIX_STREAM_TTL_SECS", "21600")
                .parse()
                .context("FENIX_STREAM_TTL_SECS must be an integer")?,
            catalog_max_bytes: env_or("FENIX_CATALOG_MAX_BYTES", "8388608")
                .parse()
                .context("FENIX_CATALOG_MAX_BYTES must be an integer")?,
            max_concurrent_streams: env_or("FENIX_MAX_CONCURRENT_STREAMS", "4")
                .parse()
                .context("FENIX_MAX_CONCURRENT_STREAMS must be an integer")?,
            allowed_origins: std::env::var("FENIX_ALLOWED_ORIGIN")
                .unwrap_or_default()
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|v| v.starts_with("https://"))
                .collect(),
            allowed_ips: env_or("ALLOWED_IP", "128.201.101.185,2804:3ed8:bab5:c501:76f9:4868:9240:c1a9")
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect(),
            wyzie_api_key: std::env::var("WYZIE_API_KEY")
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty()),
            wyzie_base_url: env_or("WYZIE_BASE_URL", "https://sub.wyzie.io")
                .trim()
                .trim_end_matches('/')
                .to_string(),
            wyzie_timeout_ms: env_or("WYZIE_TIMEOUT_MS", "4000")
                .parse::<u64>()
                .context("WYZIE_TIMEOUT_MS must be an integer")?
                .clamp(500, 30000),
            wyzie_cache_ttl_secs: env_or("WYZIE_CACHE_TTL_SECS", "21600")
                .parse::<u64>()
                .context("WYZIE_CACHE_TTL_SECS must be an integer")?
                .clamp(60, 86400),
            anime: AnimeConfig {
                hianime_base: trim_base(&env_or("HIANIME_BASE", "https://hianime.fm")),
                allanime_api: env_or("ALLANIME_API", "https://api.allanime.day/api")
                    .trim()
                    .to_string(),
                allanime_clock_host: trim_base(&env_or(
                    "ALLANIME_CLOCK_HOST",
                    "https://allanime.day",
                )),
                allanime_referer: env_or("ALLANIME_REFERER", "https://youtu-chan.com/")
                    .trim()
                    .to_string(),
                allanime_episode_hash: env_or(
                    "ALLANIME_EPISODE_HASH",
                    "d405d0edd690624b66baba3068e0edc3ac90f1597d898a1ec8db4e5c43c00fec",
                )
                .trim()
                .to_string(),
                aniskip_base: trim_base(&env_or("ANISKIP_BASE", "https://api.aniskip.com")),
                providers: env_or("ANIME_PROVIDERS", "hianime,allanime,miruro")
                    .split(',')
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty())
                    .collect(),
            },
            log_capacity: env_or("FENIX_LOG_CAPACITY", "500")
                .parse()
                .context("FENIX_LOG_CAPACITY must be an integer")?,

        })
    }

    pub fn telegram_configured(&self) -> bool {
        self.api_id.is_some() && self.api_hash.is_some()
    }
}

fn env_or(key: &str, default: &str) -> String {
    std::env::var(key).unwrap_or_else(|_| default.to_string())
}

fn trim_base(value: &str) -> String {
    value.trim().trim_end_matches('/').to_string()
}
