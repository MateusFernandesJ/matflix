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
    pub r2: R2CacheConfig,
    pub anime: AnimeConfig,
    pub log_capacity: usize,
}

/// Private Cloudflare R2 (S3-compatible) cache configuration.
/// Credentials stay strictly on the server and are redacted in Debug output.
#[derive(Clone)]
pub struct R2CacheConfig {
    pub enabled: bool,
    pub endpoint: Option<String>,
    pub bucket: Option<String>,
    pub region: String,
    pub access_key_id: Option<String>,
    pub secret_access_key: Option<String>,
    pub key_prefix: String,
    pub soft_limit_bytes: u64,
    pub segment_bytes: u64,
    pub ttl_secs: u64,
    pub max_concurrent_fills: usize,
    pub fill_on_miss: bool,
    pub request_timeout_ms: u64,
}

impl std::fmt::Debug for R2CacheConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("R2CacheConfig")
            .field("enabled", &self.enabled)
            .field("endpoint", &self.endpoint.as_ref().map(|_| "[CONFIGURED]"))
            .field("bucket", &self.bucket.as_ref().map(|_| "[CONFIGURED]"))
            .field("region", &self.region)
            .field(
                "access_key_id",
                &self.access_key_id.as_ref().map(|_| "[REDACTED]"),
            )
            .field(
                "secret_access_key",
                &self.secret_access_key.as_ref().map(|_| "[REDACTED]"),
            )
            .field("key_prefix", &self.key_prefix)
            .field("soft_limit_bytes", &self.soft_limit_bytes)
            .field("segment_bytes", &self.segment_bytes)
            .field("ttl_secs", &self.ttl_secs)
            .field("max_concurrent_fills", &self.max_concurrent_fills)
            .field("fill_on_miss", &self.fill_on_miss)
            .field("request_timeout_ms", &self.request_timeout_ms)
            .finish()
    }
}

impl Default for R2CacheConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            endpoint: None,
            bucket: None,
            region: "auto".to_string(),
            access_key_id: None,
            secret_access_key: None,
            key_prefix: "v1".to_string(),
            soft_limit_bytes: 9_900_000_000,
            segment_bytes: 4_194_304,
            ttl_secs: 604_800,
            max_concurrent_fills: 2,
            fill_on_miss: false,
            request_timeout_ms: 15_000,
        }
    }
}

impl R2CacheConfig {
    pub fn from_env() -> Result<Self> {
        let endpoint = env_opt("R2_ENDPOINT").map(|s| s.trim_end_matches('/').to_string());
        if let Some(ref ep) = endpoint {
            if !ep.starts_with("https://") && !ep.starts_with("http://") {
                bail!("R2_ENDPOINT must start with https:// or http://");
            }
        }
        let bucket = env_opt("R2_BUCKET");
        let access_key_id = env_opt("R2_ACCESS_KEY_ID");
        let secret_access_key = env_opt("R2_SECRET_ACCESS_KEY");
        let creds_complete = endpoint.is_some()
            && bucket.is_some()
            && access_key_id.is_some()
            && secret_access_key.is_some();

        let explicit_enabled = env_opt("R2_CACHE_ENABLED")
            .map(|v| parse_bool(&v))
            .transpose()
            .context("R2_CACHE_ENABLED must be true/false or 1/0")?;

        let enabled = match explicit_enabled {
            Some(true) => {
                if !creds_complete {
                    bail!("R2_CACHE_ENABLED=true requires R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY");
                }
                true
            }
            Some(false) => false,
            None => creds_complete,
        };

        let key_prefix = env_or("R2_CACHE_KEY_PREFIX", "v1")
            .trim()
            .trim_matches('/')
            .to_string();
        let key_prefix = if key_prefix.is_empty() {
            "v1".to_string()
        } else {
            key_prefix
        };

        let soft_limit_bytes = env_or("R2_CACHE_SOFT_LIMIT_BYTES", "9900000000")
            .trim()
            .parse::<u64>()
            .context("R2_CACHE_SOFT_LIMIT_BYTES must be an integer")?
            .max(1024);

        let segment_bytes = env_or("R2_CACHE_SEGMENT_BYTES", "4194304")
            .trim()
            .parse::<u64>()
            .context("R2_CACHE_SEGMENT_BYTES must be an integer")?
            .clamp(65_536, 67_108_864);

        let ttl_secs = env_or("R2_CACHE_TTL_SECS", "604800")
            .trim()
            .parse::<u64>()
            .context("R2_CACHE_TTL_SECS must be an integer")?
            .clamp(60, 2_592_000);

        let max_concurrent_fills = env_or("R2_CACHE_MAX_CONCURRENT_FILLS", "2")
            .trim()
            .parse::<usize>()
            .context("R2_CACHE_MAX_CONCURRENT_FILLS must be an integer")?
            .clamp(1, 16);

        let fill_on_miss = parse_bool(&env_or("R2_CACHE_FILL_ON_MISS", "false"))
            .context("R2_CACHE_FILL_ON_MISS must be true/false or 1/0")?;

        let request_timeout_ms = env_or("R2_CACHE_TIMEOUT_MS", "15000")
            .trim()
            .parse::<u64>()
            .context("R2_CACHE_TIMEOUT_MS must be an integer")?
            .clamp(500, 120_000);

        Ok(Self {
            enabled,
            endpoint,
            bucket,
            region: env_or("R2_REGION", "auto").trim().to_string(),
            access_key_id,
            secret_access_key,
            key_prefix,
            soft_limit_bytes,
            segment_bytes,
            ttl_secs,
            max_concurrent_fills,
            fill_on_miss,
            request_timeout_ms,
        })
    }
}

/// Anime provider configuration. All endpoints can be overridden on the VPS
/// through environment variables; no secret is stored here.
#[derive(Clone, Debug)]
pub struct AnimeConfig {
    pub animesfhd_manifest_url: String,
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
            animesfhd_manifest_url: String::new(),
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
            allowed_ips: env_or(
                "ALLOWED_IP",
                "128.201.101.185,2804:3ed8:bab5:c501:76f9:4868:9240:c1a9",
            )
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
            r2: R2CacheConfig::from_env()?,
            anime: AnimeConfig {
                animesfhd_manifest_url: env_or("ANIMESFHD_MANIFEST_URL", "").trim().to_string(),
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

fn env_opt(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn parse_bool(raw: &str) -> Result<bool> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Ok(true),
        "0" | "false" | "no" | "off" => Ok(false),
        other => bail!("invalid boolean `{other}`"),
    }
}

fn trim_base(value: &str) -> String {
    value.trim().trim_end_matches('/').to_string()
}
