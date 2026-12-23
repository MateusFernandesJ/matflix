use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use futures::future::join_all;
use rand::RngCore;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::RwLock;

use crate::config::AnimeConfig;
use crate::logs::LogStore;
use crate::selection::{now_secs, StreamResponse};

#[derive(Clone, Debug)]
pub struct ExtStream {
    pub url: String,
    pub referer: Option<String>,
    pub origin: Option<String>,
    pub mime_type: String,
    pub is_hls: bool,
    pub created_at: u64,
}

/// Subtitle track exposed by the normalized anime response.
/// `url` is always the local `/stream/vtt/{token}` proxy path.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct SubtitleTrack {
    pub url: String,
    #[serde(default)]
    pub lang: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub default: bool,
}

/// Normalized skip times. AniSkip `op` maps to `introStart`/`introEnd` and
/// `ed` maps to `outroStart`/`outroEnd`.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SkipTimes {
    pub intro_start: Option<f64>,
    pub intro_end: Option<f64>,
    pub outro_start: Option<f64>,
    pub outro_end: Option<f64>,
}

impl SkipTimes {
    pub fn has_intro(&self) -> bool {
        matches!((self.intro_start, self.intro_end), (Some(s), Some(e)) if e > s)
    }
}

#[derive(Clone, Debug)]
pub struct ExtSubtitle {
    pub url: String,
    pub referer: Option<String>,
    pub origin: Option<String>,
    pub created_at: u64,
}

#[derive(Clone, Debug, Default)]
pub struct RawSubtitle {
    pub url: String,
    pub lang: String,
    pub label: String,
    pub default: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct AnimeMeta {
    pub miruro_id: Option<String>,
    pub mal_id: Option<i64>,
    pub anilist_id: Option<i64>,
    pub episode_count: Option<u32>,
    #[serde(skip_serializing)]
    pub cached_at: u64,
}

#[derive(Clone, Default)]
pub struct ExtStore {
    pub inner: Arc<RwLock<HashMap<String, ExtStream>>>,
    pub anime_meta: Arc<RwLock<HashMap<String, AnimeMeta>>>,
    pub subtitles: Arc<RwLock<HashMap<String, ExtSubtitle>>>,
}

impl ExtStore {
    pub async fn insert(&self, stream: ExtStream) -> String {
        let mut raw = [0u8; 16];
        rand::rng().fill_bytes(&mut raw);
        let token = hex::encode(raw);
        let mut map = self.inner.write().await;
        if map.len() > 4000 {
            let cutoff = now_secs().saturating_sub(3600);
            map.retain(|_, v| v.created_at >= cutoff);
        }
        map.insert(token.clone(), stream);
        token
    }

    pub async fn get(&self, token: &str) -> Option<ExtStream> {
        let map = self.inner.read().await;
        map.get(token).cloned()
    }

    pub async fn get_meta(&self, key: &str) -> Option<AnimeMeta> {
        let map = self.anime_meta.read().await;
        let meta = map.get(key)?;
        if now_secs().saturating_sub(meta.cached_at) < 21600 {
            Some(meta.clone())
        } else {
            None
        }
    }

    pub async fn put_meta(&self, key: String, meta: AnimeMeta) {
        let mut map = self.anime_meta.write().await;
        if map.len() > 1000 {
            let cutoff = now_secs().saturating_sub(21600);
            map.retain(|_, v| v.cached_at >= cutoff);
        }
        map.insert(key, meta);
    }

    pub async fn insert_subtitle(&self, subtitle: ExtSubtitle) -> String {
        let mut raw = [0u8; 16];
        rand::rng().fill_bytes(&mut raw);
        let token = hex::encode(raw);
        let mut map = self.subtitles.write().await;
        if map.len() > 4000 {
            let cutoff = now_secs().saturating_sub(3600);
            map.retain(|_, v| v.created_at >= cutoff);
        }
        map.insert(token.clone(), subtitle);
        token
    }

    pub async fn get_subtitle(&self, token: &str) -> Option<ExtSubtitle> {
        let map = self.subtitles.read().await;
        map.get(token).cloned()
    }

    pub async fn cleanup(&self, max_age_secs: u64) -> usize {
        let cutoff = now_secs().saturating_sub(max_age_secs);
        let mut map = self.inner.write().await;
        let before = map.len();
        map.retain(|_, v| v.created_at >= cutoff);
        let removed = before.saturating_sub(map.len());
        drop(map);
        let mut meta = self.anime_meta.write().await;
        meta.retain(|_, v| v.cached_at >= now_secs().saturating_sub(21600));
        let mut subs = self.subtitles.write().await;
        subs.retain(|_, v| v.created_at >= cutoff);
        removed
    }
}

pub fn build_http_client() -> anyhow::Result<Client> {
    Ok(Client::builder()
        .local_address(std::net::IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED))
        .timeout(Duration::from_secs(12))
        .connect_timeout(Duration::from_secs(5))
        .pool_max_idle_per_host(8)
        .user_agent("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
        .build()?)
}

pub fn sign_url(secret: &[u8; 32], token: &str, url: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(secret);
    hasher.update(b":");
    hasher.update(token.as_bytes());
    hasher.update(b":");
    hasher.update(url.as_bytes());
    hex::encode(&hasher.finalize()[..16])
}

pub fn verify_url_sig(secret: &[u8; 32], token: &str, url: &str, sig: &str) -> bool {
    let expected = sign_url(secret, token, url);
    if expected.len() != sig.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in expected.bytes().zip(sig.bytes()) {
        diff |= a ^ b;
    }
    diff == 0
}

#[derive(Deserialize)]
struct MgebSource {
    file: String,
    #[serde(default, rename = "type")]
    kind: String,
    #[serde(default)]
    label: String,
}

fn extract_mgeb_sources(html: &str) -> Vec<MgebSource> {
    let Some(pos) = html.find("sources = [") else {
        return Vec::new();
    };
    let rest = &html[pos + "sources = ".len()..];
    let Some(end) = rest.find("];") else {
        return Vec::new();
    };
    let json_slice = &rest[..=end];
    serde_json::from_str::<Vec<MgebSource>>(json_slice).unwrap_or_default()
}

fn extract_query_param(url: &str, key: &str) -> Option<String> {
    let (_, query) = url.split_once('?')?;
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=')?;
        if k == key {
            return url_decode(v);
        }
    }
    None
}

fn url_decode(input: &str) -> Option<String> {
    let mut out = Vec::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                let hex_str = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
                let val = u8::from_str_radix(hex_str, 16).ok()?;
                out.push(val);
                i += 3;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

pub fn url_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => {
                out.push('%');
                out.push_str(&format!("{b:02X}"));
            }
        }
    }
    out
}

async fn resolve_mgeb(
    http: &Client,
    store: &ExtStore,
    tmdb_id: i64,
    season_ep: Option<(i32, i32)>,
) -> Vec<StreamResponse> {
    let url = match season_ep {
        Some((s, e)) => format!("https://mgeb.lat/embed/{tmdb_id}/{s}/{e}"),
        None => format!("https://mgeb.lat/embed/{tmdb_id}"),
    };
    let Ok(resp) = http.get(&url).timeout(Duration::from_secs(7)).send().await else {
        return Vec::new();
    };
    if !resp.status().is_success() {
        return Vec::new();
    }
    let Ok(html) = resp.text().await else {
        return Vec::new();
    };
    let sources = extract_mgeb_sources(&html);
    let mut out = Vec::with_capacity(sources.len());
    for (idx, src) in sources.into_iter().enumerate() {
        if !src.file.starts_with("http://") && !src.file.starts_with("https://") {
            continue;
        }
        let is_hls = src.kind.eq_ignore_ascii_case("hls")
            || src.file.contains(".m3u8")
            || src.file.contains("master.txt")
            || src.file.contains("hls.php");
        let referer = extract_query_param(&src.file, "referer")
            .or_else(|| Some("https://mgeb.lat/".to_string()));
        let mime_type = if is_hls {
            "application/vnd.apple.mpegurl".to_string()
        } else {
            "video/mp4".to_string()
        };
        let token = store
            .insert(ExtStream {
                url: src.file,
                referer,
                origin: None,
                mime_type: mime_type.clone(),
                is_hls,
                created_at: now_secs(),
            })
            .await;
        let label = if src.label.trim().is_empty() {
            format!("MegaEmbed {}", idx + 1)
        } else {
            format!("MegaEmbed · {}", src.label.trim())
        };
        let playback_url = if is_hls {
            format!("/stream/hls/{token}")
        } else {
            format!("/stream/ext/{token}")
        };
        out.push(StreamResponse {
            token,
            title: label.clone(),
            description: if is_hls {
                "HLS PT-BR".into()
            } else {
                "MP4 Direto".into()
            },
            quality: if is_hls {
                "HLS PT-BR".into()
            } else {
                "HD".into()
            },
            mime_type,
            size_bytes: 0,
            file_name: format!(
                "mgeb_{tmdb_id}_{}.{}",
                idx + 1,
                if is_hls { "m3u8" } else { "mp4" }
            ),
            playback_url,
            subtitles_url: None,
            provider: Some("mgeb".into()),
            kind: None,
            is_hls,
            subtitles: Vec::new(),
            skip_times: None,
            cache_token: None,
            cache_playback_url: None,
        });
    }
    out
}

#[derive(Deserialize)]
struct CotonetResp {
    #[serde(default)]
    streams: Vec<CotonetStream>,
}

#[derive(Deserialize)]
struct CotonetStream {
    #[serde(default)]
    url: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    name: String,
}

async fn resolve_cotonet(
    http: &Client,
    store: &ExtStore,
    imdb_id: &str,
    season_ep: Option<(i32, i32)>,
) -> Vec<StreamResponse> {
    if !imdb_id.starts_with("tt") {
        return Vec::new();
    }
    let endpoint = match season_ep {
        Some((s, e)) => format!(
            "https://cotonetnet-cotonet.hf.space/stream/series/cotonet:{imdb_id}:{s}:{e}.json"
        ),
        None => format!("https://cotonetnet-cotonet.hf.space/stream/movie/cotonet:{imdb_id}.json"),
    };
    let Ok(resp) = http
        .get(&endpoint)
        .timeout(Duration::from_secs(7))
        .send()
        .await
    else {
        return Vec::new();
    };
    if !resp.status().is_success() {
        return Vec::new();
    }
    let Ok(parsed) = resp.json::<CotonetResp>().await else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (idx, item) in parsed.streams.into_iter().enumerate() {
        if !item.url.starts_with("http://") && !item.url.starts_with("https://") {
            continue;
        }
        let is_hls = item.url.contains(".m3u8");
        let mime_type = if is_hls {
            "application/vnd.apple.mpegurl"
        } else if item.url.ends_with(".mkv") {
            "video/x-matroska"
        } else {
            "video/mp4"
        }
        .to_string();
        let token = store
            .insert(ExtStream {
                url: item.url,
                referer: None,
                origin: None,
                mime_type: mime_type.clone(),
                is_hls,
                created_at: now_secs(),
            })
            .await;
        let label = if !item.title.trim().is_empty() {
            format!("Cotonet · {}", item.title.trim())
        } else if !item.name.trim().is_empty() {
            format!("Cotonet · {}", item.name.trim())
        } else {
            format!("Cotonet {}", idx + 1)
        };
        let playback_url = if is_hls {
            format!("/stream/hls/{token}")
        } else {
            format!("/stream/ext/{token}")
        };
        out.push(StreamResponse {
            token,
            title: label,
            description: "Stream direto PT".into(),
            quality: "1080p".into(),
            mime_type,
            size_bytes: 0,
            file_name: format!("cotonet_{imdb_id}_{}.mp4", idx + 1),
            playback_url,
            subtitles_url: None,
            provider: Some("cotonet".into()),
            kind: None,
            is_hls,
            subtitles: Vec::new(),
            skip_times: None,
            cache_token: None,
            cache_playback_url: None,
        });
    }
    out
}

fn extract_quoted_field(haystack: &str, prefix: &str) -> Option<String> {
    let idx = haystack.find(prefix)?;
    let rest = &haystack[idx + prefix.len()..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

fn extract_array_num(haystack: &str, prefix: &str) -> Option<i64> {
    let raw = extract_quoted_field(haystack, prefix)?;
    raw.parse::<i64>().ok()
}

fn extract_u32_field(haystack: &str, prefix: &str) -> Option<u32> {
    let idx = haystack.find(prefix)?;
    let rest = &haystack[idx + prefix.len()..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<u32>().ok()
}

async fn resolve_anilist_fallback(http: &Client, query: &str) -> Option<(i64, i64, Option<u32>)> {
    let payload = serde_json::json!({
        "query": "query ($s: String) { Media(search: $s, type: ANIME, sort: POPULARITY_DESC) { id idMal episodes } }",
        "variables": { "s": query }
    });
    let resp = http
        .post("https://graphql.anilist.co")
        .timeout(Duration::from_secs(6))
        .json(&payload)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let val: serde_json::Value = resp.json().await.ok()?;
    let media = val.get("data")?.get("Media")?;
    let id = media.get("id")?.as_i64()?;
    let mal_id = media.get("idMal").and_then(|v| v.as_i64())?;
    let eps = media
        .get("episodes")
        .and_then(|v| v.as_u64())
        .map(|n| n as u32);
    Some((id, mal_id, eps))
}

pub async fn resolve_anime_meta(
    http: &Client,
    store: &ExtStore,
    query: &str,
    tmdb_id: Option<i64>,
) -> AnimeMeta {
    let clean_q = query.trim();
    let cache_key = format!("{}:{}", tmdb_id.unwrap_or(0), clean_q.to_lowercase());
    if let Some(cached) = store.get_meta(&cache_key).await {
        return cached;
    }

    let mut miruro_id: Option<String> = None;
    let mut mal_id: Option<i64> = None;
    let mut anilist_id: Option<i64> = None;
    let mut episode_count: Option<u32> = None;

    if !clean_q.is_empty() {
        let search_url = format!("https://miruro.cx/search?q={}", url_encode(clean_q));
        if let Ok(resp) = http
            .get(&search_url)
            .timeout(Duration::from_secs(7))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(html) = resp.text().await {
                    if let Some(pos) = html.find("items:[") {
                        let slice = &html[pos + "items:[".len()..];
                        let end = slice
                            .find(",entityItems:")
                            .unwrap_or(slice.len().min(32000));
                        let items_chunk = &slice[..end];
                        let chunks: Vec<&str> = items_chunk.split("},{id:\"").collect();

                        let tmdb_needle_tv = tmdb_id.map(|id| format!("tmdb_tv:[\"{id}\"]"));
                        let tmdb_needle_mv = tmdb_id.map(|id| format!("tmdb_movie:[\"{id}\"]"));

                        let chosen = chunks
                            .iter()
                            .find(|c| {
                                tmdb_needle_tv.as_ref().is_some_and(|n| c.contains(n))
                                    || tmdb_needle_mv.as_ref().is_some_and(|n| c.contains(n))
                            })
                            .or_else(|| chunks.first());

                        if let Some(entry) = chosen {
                            miruro_id = extract_quoted_field(entry, "{id:\"")
                                .or_else(|| entry.split('"').next().map(str::to_string))
                                .filter(|s| !s.is_empty() && s.len() < 64);
                            mal_id = extract_array_num(entry, "mal:[\"");
                            anilist_id = extract_array_num(entry, "anilist:[\"");
                            episode_count = extract_u32_field(entry, "episode_count:");
                        }
                    }
                }
            }
        }
    }

    if mal_id.is_none() && !clean_q.is_empty() {
        if let Some((al_id, m_id, eps)) = resolve_anilist_fallback(http, clean_q).await {
            anilist_id = anilist_id.or(Some(al_id));
            mal_id = Some(m_id);
            episode_count = episode_count.or(eps);
        }
    }

    let meta = AnimeMeta {
        miruro_id,
        mal_id,
        anilist_id,
        episode_count,
        cached_at: now_secs(),
    };
    store.put_meta(cache_key, meta.clone()).await;
    meta
}

async fn resolve_miruro_streams(
    http: &Client,
    store: &ExtStore,
    title: &str,
    tmdb_id: i64,
    ep: i32,
) -> Vec<StreamResponse> {
    let meta = resolve_anime_meta(http, store, title, Some(tmdb_id)).await;
    let Some(show_id) = meta.miruro_id else {
        return Vec::new();
    };
    let watch_url = format!("https://miruro.cx/watch/{show_id}/x?ep={ep}");
    let Ok(resp) = http
        .get(&watch_url)
        .timeout(Duration::from_secs(8))
        .send()
        .await
    else {
        return Vec::new();
    };
    if !resp.status().is_success() {
        return Vec::new();
    }
    let Ok(html) = resp.text().await else {
        return Vec::new();
    };
    let Some(start) = html.find("tracks:[") else {
        return Vec::new();
    };
    let rest = &html[start + "tracks:[".len()..];
    let end = rest.find("],config:").unwrap_or(rest.len().min(48000));
    let tracks_chunk = &rest[..end];

    let mut collected: Vec<(u8, StreamResponse)> = Vec::new();
    for track_part in tracks_chunk.split("{track:\"").skip(1) {
        let track_kind = track_part.split('"').next().unwrap_or("");
        let prio = match track_kind {
            "dub" => 0u8,
            "ssub" => 1u8,
            "sub" => 2u8,
            _ => continue,
        };
        for srv_part in track_part.split("{server:\"").skip(1) {
            let srv_name = srv_part.split('"').next().unwrap_or("miruro");
            let origin = extract_quoted_field(srv_part, "Origin:\"");
            let referer = extract_quoted_field(srv_part, "Referer:\"");
            let Some(streams_idx) = srv_part.find("streams:[") else {
                continue;
            };
            let streams_slice = &srv_part[streams_idx + "streams:[".len()..];
            let streams_end = streams_slice
                .find(']')
                .unwrap_or(streams_slice.len().min(4096));
            for s_part in streams_slice[..streams_end].split("url:\"").skip(1) {
                let Some(url_end) = s_part.find('"') else {
                    continue;
                };
                let stream_url = &s_part[..url_end];
                if !stream_url.starts_with("http://") && !stream_url.starts_with("https://") {
                    continue;
                }
                let is_hls = s_part.contains("format:\"hls\"") || stream_url.contains(".m3u8");
                let mime_type = if is_hls {
                    "application/vnd.apple.mpegurl".to_string()
                } else {
                    "video/mp4".to_string()
                };
                let token = store
                    .insert(ExtStream {
                        url: stream_url.to_string(),
                        referer: referer.clone(),
                        origin: origin.clone(),
                        mime_type: mime_type.clone(),
                        is_hls,
                        created_at: now_secs(),
                    })
                    .await;
                let playback_url = if is_hls {
                    format!("/stream/hls/{token}")
                } else {
                    format!("/stream/ext/{token}")
                };
                let tag = match track_kind {
                    "dub" => "DUB",
                    "ssub" => "SUB",
                    _ => "SUB",
                };
                collected.push((
                    prio,
                    StreamResponse {
                        token,
                        title: format!("Miruro ({tag}) · {srv_name}"),
                        description: format!("ani-cli / Miruro {tag}"),
                        quality: format!("HLS {tag}"),
                        mime_type,
                        size_bytes: 0,
                        file_name: format!(
                            "miruro_{tmdb_id}_ep{ep}.{}",
                            if is_hls { "m3u8" } else { "mp4" }
                        ),
                        playback_url,
                        subtitles_url: None,
                        provider: Some("miruro".into()),
                        kind: None,
                        is_hls,
                        subtitles: Vec::new(),
                        skip_times: None,
                        cache_token: None,
                        cache_playback_url: None,
                    },
                ));
                if collected.len() >= 6 {
                    break;
                }
            }
            if collected.len() >= 6 {
                break;
            }
        }
    }
    collected.sort_by_key(|(p, _)| *p);
    collected.into_iter().take(4).map(|(_, s)| s).collect()
}

pub async fn resolve_external_streams(
    http: &Client,
    store: &ExtStore,
    tmdb_id: i64,
    imdb_id: Option<&str>,
    title: Option<&str>,
    season_ep: Option<(i32, i32)>,
) -> Vec<StreamResponse> {
    let mgeb_fut = resolve_mgeb(http, store, tmdb_id, season_ep);
    let cotonet_fut = async {
        match imdb_id {
            Some(id) if !id.trim().is_empty() => {
                resolve_cotonet(http, store, id.trim(), season_ep).await
            }
            _ => Vec::new(),
        }
    };
    let miruro_fut = async {
        match (title, season_ep) {
            (Some(t), Some((_, ep))) if !t.trim().is_empty() => {
                resolve_miruro_streams(http, store, t.trim(), tmdb_id, ep).await
            }
            (Some(t), None) if !t.trim().is_empty() => {
                resolve_miruro_streams(http, store, t.trim(), tmdb_id, 1).await
            }
            _ => Vec::new(),
        }
    };
    let (mut mgeb, miruro, cotonet) = tokio::join!(mgeb_fut, miruro_fut, cotonet_fut);
    mgeb.extend(miruro);
    mgeb.extend(cotonet);
    mgeb
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SkipInterval {
    #[serde(rename = "startTime")]
    pub start_time: f64,
    #[serde(rename = "endTime")]
    pub end_time: f64,
}

#[derive(Clone, Debug, Serialize)]
pub struct SkipTimesResponse {
    pub found: bool,
    pub op: Option<SkipInterval>,
    pub ed: Option<SkipInterval>,
    #[serde(flatten)]
    pub normalized: SkipTimes,
}

impl SkipTimesResponse {
    pub fn not_found() -> Self {
        Self {
            found: false,
            op: None,
            ed: None,
            normalized: SkipTimes::default(),
        }
    }

    pub fn skip_times(&self) -> SkipTimes {
        let mut out = SkipTimes::default();
        if let Some(op) = &self.op {
            if op.end_time > op.start_time {
                out.intro_start = Some(op.start_time);
                out.intro_end = Some(op.end_time);
            }
        }
        if let Some(ed) = &self.ed {
            if ed.end_time > ed.start_time {
                out.outro_start = Some(ed.start_time);
                out.outro_end = Some(ed.end_time);
            }
        }
        out
    }
}

#[derive(Deserialize)]
struct AniSkipApiResp {
    #[serde(default)]
    found: bool,
    #[serde(default)]
    results: Vec<AniSkipResult>,
}

#[derive(Deserialize)]
struct AniSkipResult {
    #[serde(rename = "skipType")]
    skip_type: String,
    interval: SkipInterval,
}

pub async fn fetch_aniskip(
    http: &Client,
    base: &str,
    mal_id: i64,
    episode: i32,
    length: f64,
) -> SkipTimesResponse {
    if mal_id <= 0 || episode <= 0 {
        return SkipTimesResponse::not_found();
    }
    let url = format!(
        "{}/v2/skip-times/{mal_id}/{episode}?types=op&types=ed&episodeLength={length:.0}",
        base.trim_end_matches('/')
    );
    let Ok(resp) = http.get(&url).timeout(Duration::from_secs(5)).send().await else {
        return SkipTimesResponse::not_found();
    };
    if !resp.status().is_success() {
        return SkipTimesResponse::not_found();
    }
    let Ok(parsed) = resp.json::<AniSkipApiResp>().await else {
        return SkipTimesResponse::not_found();
    };
    let mut op = None;
    let mut ed = None;
    for r in parsed.results {
        if r.skip_type == "op" && op.is_none() {
            op = Some(r.interval);
        } else if r.skip_type == "ed" && ed.is_none() {
            ed = Some(r.interval);
        }
    }
    let mut response = SkipTimesResponse {
        found: parsed.found && (op.is_some() || ed.is_some()),
        op,
        ed,
        normalized: SkipTimes::default(),
    };
    response.normalized = response.skip_times();
    response
}

pub fn rewrite_m3u8(body: &str, base_url: &str, token: &str, secret: &[u8; 32]) -> String {
    let mut out = String::with_capacity(body.len() * 2);
    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            out.push('\n');
            continue;
        }
        if trimmed.starts_with('#') {
            if let Some(rewritten) = rewrite_uri_attr(trimmed, base_url, token, secret) {
                out.push_str(&rewritten);
            } else {
                out.push_str(trimmed);
            }
            out.push('\n');
            continue;
        }
        let abs = resolve_relative_url(base_url, trimmed);
        let sig = sign_url(secret, token, &abs);
        out.push_str(&format!("{token}?u={}&s={sig}\n", url_encode(&abs)));
    }
    out
}

fn rewrite_uri_attr(line: &str, base_url: &str, token: &str, secret: &[u8; 32]) -> Option<String> {
    let marker = "URI=\"";
    let start = line.find(marker)?;
    let after = &line[start + marker.len()..];
    let end = after.find('"')?;
    let raw_uri = &after[..end];
    let abs = resolve_relative_url(base_url, raw_uri);
    let sig = sign_url(secret, token, &abs);
    let proxied = format!("{token}?u={}&s={sig}", url_encode(&abs));
    Some(format!(
        "{}{}{}",
        &line[..start + marker.len()],
        proxied,
        &after[end..]
    ))
}

fn resolve_relative_url(base_url: &str, raw: &str) -> String {
    if raw.starts_with("http://") || raw.starts_with("https://") {
        return raw.to_string();
    }
    if raw.starts_with("//") {
        return format!("https:{raw}");
    }
    let scheme_end = base_url.find("://").map(|i| i + 3).unwrap_or(0);
    let origin_end = base_url[scheme_end..]
        .find('/')
        .map(|i| scheme_end + i)
        .unwrap_or(base_url.len());
    let origin = &base_url[..origin_end];
    if raw.starts_with('/') {
        return format!("{origin}{raw}");
    }
    let no_query = base_url.split('?').next().unwrap_or(base_url);
    let dir_end = no_query.rfind('/').unwrap_or(origin_end);
    format!("{}/{}", &no_query[..dir_end], raw)
}

// ---------------------------------------------------------------------------
// Anime feature: normalization, HiAnime (primary), AllAnime (ani-cli fallback),
// Miruro (existing fallback), AniSkip, VTT proxy helpers and structured logs.
// ---------------------------------------------------------------------------

fn url_origin(url: &str) -> String {
    let trimmed = url.trim();
    if let Some(pos) = trimmed.find("://") {
        let rest = &trimmed[pos + 3..];
        let end = rest
            .find(['/', '?', '#'])
            .map(|i| pos + 3 + i)
            .unwrap_or(trimmed.len());
        return trimmed[..end].to_string();
    }
    String::new()
}

fn html_unescape(input: &str) -> String {
    input
        .replace("&amp;", "&")
        .replace("&#039;", "'")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&quot;", "\"")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&nbsp;", " ")
}

fn strip_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    for c in input.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    html_unescape(out.trim())
}

/// Extract an attribute value from an HTML tag fragment. The attribute name
/// must be a full token, so `id` never matches `data-id`.
fn html_attr(tag: &str, name: &str) -> Option<String> {
    let needle = format!("{name}=\"");
    let mut from = 0usize;
    while let Some(rel) = tag[from..].find(&needle) {
        let idx = from + rel;
        let boundary_ok = idx == 0
            || tag[..idx]
                .chars()
                .last()
                .is_some_and(|c| c.is_whitespace() || c == '<');
        if boundary_ok {
            let start = idx + needle.len();
            let end = tag[start..].find('"')?;
            return Some(html_unescape(&tag[start..start + end]));
        }
        from = idx + needle.len();
    }
    None
}

fn first_html_attr(doc: &str, name: &str) -> Option<String> {
    for chunk in doc.split('<').skip(1) {
        let end = chunk
            .find('>')
            .map(|i| i + 1)
            .unwrap_or(chunk.len().min(4096));
        if let Some(value) = html_attr(&chunk[..end], name) {
            return Some(value);
        }
    }
    None
}

fn normalize_title_key(input: &str) -> String {
    input
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// Pick the closest title match: exact normalized match first, then prefix and
/// substring matches, otherwise the first result.
fn choose_best_match(items: &[(String, String)], query: &str) -> Option<String> {
    if items.is_empty() {
        return None;
    }
    let q = normalize_title_key(query);
    let mut best: Option<(u8, usize, &str)> = None;
    for (idx, (id, title)) in items.iter().enumerate() {
        let key = normalize_title_key(title);
        let score = if !q.is_empty() && key == q {
            0
        } else if !q.is_empty() && (key.starts_with(&q) || q.starts_with(&key)) {
            1
        } else if !q.is_empty() && (key.contains(&q) || q.contains(&key)) {
            2
        } else {
            3
        };
        if best.is_none_or(|(bs, bi, _)| score < bs || (score == bs && idx < bi)) {
            best = Some((score, idx, id.as_str()));
        }
    }
    best.map(|(_, _, id)| id.to_string())
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    fn val(c: u8) -> Option<u8> {
        match c {
            b'A'..=b'Z' => Some(c - b'A'),
            b'a'..=b'z' => Some(c - b'a' + 26),
            b'0'..=b'9' => Some(c - b'0' + 52),
            b'+' | b'-' => Some(62),
            b'/' | b'_' => Some(63),
            _ => None,
        }
    }
    let bytes: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .take_while(|b| *b != b'=')
        .collect();
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    let mut i = 0usize;
    while i + 4 <= bytes.len() {
        let a = val(bytes[i])?;
        let b = val(bytes[i + 1])?;
        let c = val(bytes[i + 2])?;
        let d = val(bytes[i + 3])?;
        out.push((a << 2) | (b >> 4));
        out.push((b << 4) | (c >> 2));
        out.push((c << 6) | d);
        i += 4;
    }
    let rem = bytes.len() - i;
    if rem >= 2 {
        let a = val(bytes[i])?;
        let b = val(bytes[i + 1])?;
        out.push((a << 2) | (b >> 4));
        if rem == 3 {
            let c = val(bytes[i + 2])?;
            out.push((b << 4) | (c >> 2));
        }
    } else if rem == 1 {
        return None;
    }
    Some(out)
}

fn hex_decode(input: &str) -> Option<Vec<u8>> {
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(clean.len() / 2);
    for pair in clean.chunks(2) {
        let hi = (pair[0] as char).to_digit(16)?;
        let lo = (pair[1] as char).to_digit(16)?;
        out.push(((hi << 4) | lo) as u8);
    }
    Some(out)
}

/// Normalize subtitle language labels/codes and prioritize Portuguese (Brazil).
/// Generic Portuguese labels without a Portugal marker map to `pt-BR`, matching
/// the product requirement to prefer Brazilian Portuguese.
pub fn normalize_subtitle_lang(raw_lang: &str, raw_label: &str) -> String {
    let lang = raw_lang.trim().to_ascii_lowercase();
    let label = raw_label.to_lowercase();
    let both = format!("{lang} {label}");
    if both.contains("pt-pt") || both.contains("portugal") {
        return "pt-PT".into();
    }
    if both.contains("pt-br")
        || both.contains("pt_br")
        || both.contains("brazil")
        || both.contains("brasil")
        || matches!(lang.as_str(), "pt" | "por" | "pb")
        || both.contains("portug")
    {
        return "pt-BR".into();
    }
    if matches!(lang.as_str(), "es" | "spa" | "es-419" | "es-es")
        || both.contains("spanish")
        || both.contains("espa")
        || both.contains("castellano")
        || both.contains("latino")
    {
        return "es".into();
    }
    if matches!(lang.as_str(), "en" | "eng" | "en-us" | "en-gb")
        || both.contains("english")
        || both.contains("ingl")
    {
        return "en".into();
    }
    if lang.is_empty() {
        "und".into()
    } else {
        lang
    }
}

fn subtitle_priority(lang: &str) -> u8 {
    match lang {
        "pt-BR" => 0,
        "pt-PT" => 1,
        l if l.starts_with("pt") => 2,
        "es" => 3,
        l if l.starts_with("es") => 4,
        "en" => 5,
        l if l.starts_with("en") => 6,
        _ => 7,
    }
}

/// Sort tracks with pt-BR first and mark the best track as default.
pub fn sort_subtitles(mut tracks: Vec<SubtitleTrack>) -> Vec<SubtitleTrack> {
    tracks.sort_by(|a, b| {
        subtitle_priority(&a.lang)
            .cmp(&subtitle_priority(&b.lang))
            .then_with(|| a.lang.cmp(&b.lang))
            .then_with(|| a.label.cmp(&b.label))
            .then_with(|| a.url.cmp(&b.url))
    });
    for (idx, track) in tracks.iter_mut().enumerate() {
        track.default = idx == 0;
    }
    tracks
}

async fn proxy_subtitles(
    store: &ExtStore,
    referer: Option<&str>,
    origin: Option<&str>,
    raw: Vec<RawSubtitle>,
) -> Vec<SubtitleTrack> {
    let mut out = Vec::new();
    let mut seen = Vec::new();
    for sub in raw.into_iter().take(16) {
        let url = sub.url.trim();
        if !url.starts_with("http://") && !url.starts_with("https://") {
            continue;
        }
        if seen.iter().any(|u: &String| u == url) {
            continue;
        }
        seen.push(url.to_string());
        let token = store
            .insert_subtitle(ExtSubtitle {
                url: url.to_string(),
                referer: referer.map(str::to_string),
                origin: origin.map(str::to_string),
                created_at: now_secs(),
            })
            .await;
        let lang = normalize_subtitle_lang(&sub.lang, &sub.label);
        let label = if sub.label.trim().is_empty() {
            lang.clone()
        } else {
            sub.label.trim().to_string()
        };
        out.push(SubtitleTrack {
            url: format!("/stream/vtt/{token}"),
            lang,
            label,
            default: sub.default,
        });
    }
    sort_subtitles(out)
}

/// Convert SRT text to WebVTT; already-VTT payloads are returned unchanged
/// (without a UTF-8 BOM).
pub fn normalize_vtt(body: &str) -> String {
    let trimmed = body.trim_start_matches('\u{feff}').trim_start();
    if trimmed.starts_with("WEBVTT") {
        return trimmed.to_string();
    }
    let mut out = String::from("WEBVTT\n\n");
    for line in trimmed.lines() {
        if line.contains("-->") {
            out.push_str(&line.replace(',', "."));
        } else {
            out.push_str(line);
        }
        out.push('\n');
    }
    out
}

// ---- HiAnime provider ------------------------------------------------------

struct HiServer {
    name: String,
    embed: String,
}

struct EmbedResult {
    stream_url: String,
    is_hls: bool,
    subtitles: Vec<RawSubtitle>,
    intro: Option<(f64, f64)>,
    outro: Option<(f64, f64)>,
    mal_id: Option<i64>,
}

struct ProviderResolve {
    provider: String,
    streams: Vec<StreamResponse>,
    intro: Option<(f64, f64)>,
    outro: Option<(f64, f64)>,
    mal_id: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct AnimesFhdMetaItem {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(rename = "type", default)]
    media_type: String,
}

#[derive(Debug, Deserialize, Default)]
struct AnimesFhdCatalogResponse {
    #[serde(default)]
    metas: Vec<AnimesFhdMetaItem>,
}

#[derive(Debug, Deserialize)]
struct AnimesFhdVideoItem {
    id: String,
    season: i32,
    episode: i32,
}

#[derive(Debug, Deserialize, Default)]
struct AnimesFhdMetaResponse {
    #[serde(default)]
    meta: AnimesFhdMeta,
}

#[derive(Debug, Deserialize, Default)]
struct AnimesFhdMeta {
    #[serde(default)]
    videos: Vec<AnimesFhdVideoItem>,
}

#[derive(Debug, Deserialize)]
struct AnimesFhdStreamEntry {
    #[serde(default)]
    url: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    title: String,
}

#[derive(Debug, Deserialize, Default)]
struct AnimesFhdStreamsResponse {
    #[serde(default)]
    streams: Vec<AnimesFhdStreamEntry>,
}

async fn animesfhd_search_terms(http: &Client, title: &str) -> Vec<String> {
    let original = title.trim().to_string();
    let mut terms: Vec<String> = Vec::new();
    if title.trim().is_empty() || title.is_ascii() {
        return vec![original];
    }

    let payload = serde_json::json!({
        "query": "query ($search: String) { Media(search: $search, type: ANIME) { title { romaji english native } } }",
        "variables": { "search": title.trim() }
    });
    let Ok(response) = http
        .post("https://graphql.anilist.co")
        .timeout(Duration::from_secs(4))
        .json(&payload)
        .send()
        .await
    else {
        return vec![original];
    };
    if !response.status().is_success() {
        return vec![original];
    }
    let Ok(value) = response.json::<serde_json::Value>().await else {
        return vec![original];
    };
    let Some(titles) = value
        .get("data")
        .and_then(|data| data.get("Media"))
        .and_then(|media| media.get("title"))
    else {
        return vec![original];
    };
    for field in ["english", "romaji", "native"] {
        if let Some(value) = titles.get(field).and_then(|value| value.as_str()) {
            if !value.trim().is_empty()
                && !terms.iter().any(|term| term.eq_ignore_ascii_case(value))
            {
                terms.push(value.trim().to_string());
            }
        }
    }
    if !terms
        .iter()
        .any(|term| term.eq_ignore_ascii_case(&original))
    {
        terms.push(original);
    }
    terms
}

fn animesfhd_base(manifest: &str) -> String {
    manifest
        .trim()
        .trim_end_matches('/')
        .trim_end_matches("manifest.json")
        .trim_end_matches('/')
        .to_string()
}

fn animesfhd_kind(text: &str) -> &'static str {
    let value = text.to_ascii_lowercase();
    if value.contains("dub")
        || value.contains("pt-br")
        || value.contains("ptbr")
        || value.contains("dublado")
        || value.contains("🇧🇷")
    {
        "dub"
    } else {
        "sub"
    }
}

fn animesfhd_quality(text: &str) -> String {
    let value = text.to_ascii_lowercase();
    ["4k", "2160p", "1080p", "720p", "480p"]
        .iter()
        .find(|quality| value.contains(**quality))
        .map(|quality| quality.to_ascii_uppercase())
        .unwrap_or_default()
}

fn animesfhd_title_base(title: &str) -> String {
    normalize_title_key(title).replace("dublado", "")
}

fn animesfhd_title_score(name: &str, terms: &[String]) -> u8 {
    let key = normalize_title_key(name);
    terms
        .iter()
        .map(|term| {
            let query = normalize_title_key(term);
            if !query.is_empty() && key == query {
                0
            } else if !query.is_empty() && (key.starts_with(&query) || query.starts_with(&key)) {
                1
            } else if !query.is_empty() && (key.contains(&query) || query.contains(&key)) {
                2
            } else {
                3
            }
        })
        .min()
        .unwrap_or(3)
}

async fn resolve_animesfhd(
    http: &Client,
    store: &ExtStore,
    manifest: &str,
    title: &str,
    season: Option<i32>,
    episode: i32,
) -> Result<ProviderResolve, String> {
    let base = animesfhd_base(manifest);
    if base.is_empty() || title.trim().is_empty() {
        return Err("missing AnimesFHD manifest or title".into());
    }
    let is_movie = season.is_none();
    let resource = if is_movie { "movie" } else { "series" };
    let catalog = if is_movie {
        "afhd-filmes"
    } else {
        "afhd-populares"
    };
    let search_terms = animesfhd_search_terms(http, title).await;
    let mut metas = Vec::new();
    for term in &search_terms {
        let search_url = format!(
            "{base}/catalog/{resource}/{catalog}/search={}.json",
            url_encode(&term)
        );
        let response = http
            .get(search_url)
            .timeout(Duration::from_secs(6))
            .send()
            .await
            .map_err(|e| format!("catalog request: {e}"))?
            .error_for_status()
            .map_err(|e| format!("catalog status: {e}"))?
            .json::<AnimesFhdCatalogResponse>()
            .await
            .map_err(|e| format!("catalog json: {e}"))?;
        metas.extend(response.metas);
    }
    let mut seen = std::collections::HashSet::new();
    let mut ranked: Vec<AnimesFhdMetaItem> = metas
        .into_iter()
        .filter(|item| seen.insert(item.id.clone()))
        .collect();
    ranked.sort_by_key(|item| animesfhd_title_score(&item.name, &search_terms));
    let best_base = ranked
        .first()
        .map(|item| animesfhd_title_base(&item.name))
        .unwrap_or_default();
    let selected: Vec<AnimesFhdMetaItem> = ranked
        .into_iter()
        .filter(|item| animesfhd_title_base(&item.name) == best_base)
        .take(4)
        .collect();
    if selected.is_empty() {
        return Err("AnimesFHD returned no catalog results".into());
    }

    let candidates: Vec<(String, String)> = if is_movie {
        selected
            .into_iter()
            .filter(|item| item.media_type.is_empty() || item.media_type == "movie")
            .map(|item| (item.id.clone(), item.name))
            .collect()
    } else {
        let wanted_season = season.unwrap_or(1);
        let requests = selected.into_iter().map(|item| {
            let url = format!("{base}/meta/{resource}/{}.json", url_encode(&item.id));
            let client = http.clone();
            async move {
                let response = client
                    .get(url)
                    .timeout(Duration::from_secs(6))
                    .send()
                    .await
                    .ok()?;
                let meta = response.json::<AnimesFhdMetaResponse>().await.ok()?;
                meta.meta
                    .videos
                    .into_iter()
                    .find(|video| video.season == wanted_season && video.episode == episode)
                    .map(|video| (video.id, item.name))
            }
        });
        join_all(requests).await.into_iter().flatten().collect()
    };
    if candidates.is_empty() {
        return Err(format!(
            "AnimesFHD has no match for S{}E{}",
            season.unwrap_or(0),
            episode
        ));
    }

    let requests =
        candidates
            .into_iter()
            .enumerate()
            .map(|(candidate_index, (video_id, series_name))| {
                let url = format!("{base}/stream/{resource}/{}.json", url_encode(&video_id));
                let client = http.clone();
                let store = store.clone();
                async move {
                    let response = client
                        .get(url)
                        .timeout(Duration::from_secs(6))
                        .send()
                        .await
                        .ok()?;
                    let payload = response.json::<AnimesFhdStreamsResponse>().await.ok()?;
                    let mut tracks = Vec::new();
                    for (stream_index, source) in payload.streams.into_iter().enumerate() {
                        let source_url = source.url.trim().to_string();
                        if !(source_url.starts_with("http://")
                            || source_url.starts_with("https://"))
                        {
                            continue;
                        }
                        let text = format!("{} {} {}", series_name, source.name, source.title);
                        let kind = animesfhd_kind(&text);
                        let quality = animesfhd_quality(&text);
                        let is_hls = source_url.contains(".m3u8")
                            || source_url.contains("master.txt")
                            || source_url.contains("hls.php");
                        if is_hls {
                            continue;
                        }
                        let token = store
                            .insert(ExtStream {
                                url: source_url,
                                referer: None,
                                origin: None,
                                mime_type: if is_hls {
                                    "application/vnd.apple.mpegurl"
                                } else {
                                    "video/mp4"
                                }
                                .into(),
                                is_hls,
                                created_at: now_secs(),
                            })
                            .await;
                        tracks.push(StreamResponse {
                            token: token.clone(),
                            title: format!(
                                "{}{} (AnimesFHD)",
                                if kind == "dub" {
                                    "Dublado PT-BR"
                                } else {
                                    "Legendado / Original"
                                },
                                if quality.is_empty() {
                                    String::new()
                                } else {
                                    format!(" - {quality}")
                                }
                            ),
                            description: "AnimesFHD".into(),
                            quality: String::new(),
                            mime_type: if is_hls {
                                "application/vnd.apple.mpegurl"
                            } else {
                                "video/mp4"
                            }
                            .into(),
                            size_bytes: 0,
                            file_name: format!(
                                "animesfhd_{candidate_index}_{stream_index}.{}",
                                if is_hls { "m3u8" } else { "mp4" }
                            ),
                            playback_url: if is_hls {
                                format!("/stream/hls/{token}")
                            } else {
                                format!("/stream/ext/{token}")
                            },
                            subtitles_url: None,
                            provider: Some("animesfhd".into()),
                            kind: Some(kind.into()),
                            is_hls,
                            subtitles: Vec::new(),
                            skip_times: None,
                            cache_token: None,
                            cache_playback_url: None,
                        });
                    }
                    Some(tracks)
                }
            });
    let streams: Vec<StreamResponse> = join_all(requests)
        .await
        .into_iter()
        .flatten()
        .flatten()
        .collect();
    if streams.is_empty() {
        return Err("AnimesFHD returned no playable streams".into());
    }
    Ok(ProviderResolve {
        provider: "animesfhd".into(),
        streams,
        intro: None,
        outro: None,
        mal_id: None,
    })
}

fn slug_from_href(href: &str) -> Option<String> {
    let path = href.split(['?', '#']).next()?.trim_end_matches('/');
    let candidate = path
        .split("/watch/")
        .nth(1)
        .unwrap_or_else(|| path.rsplit('/').next().unwrap_or(""));
    if candidate.is_empty() {
        return None;
    }
    let suffix = candidate.rsplit('-').next()?;
    if !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()) {
        Some(candidate.to_string())
    } else {
        None
    }
}

fn parse_hianime_search(html: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for chunk in html.split("film-detail").skip(1) {
        let window = &chunk[..chunk.len().min(3000)];
        let Some(a_pos) = window.find("<a") else {
            continue;
        };
        let anchor = &window[a_pos..];
        let tag_end = anchor
            .find('>')
            .map(|i| i + 1)
            .unwrap_or(anchor.len().min(600));
        let tag = &anchor[..tag_end];
        let Some(href) = html_attr(tag, "href") else {
            continue;
        };
        let Some(slug) = slug_from_href(&href) else {
            continue;
        };
        let title = html_attr(tag, "title")
            .filter(|t| !t.trim().is_empty())
            .or_else(|| {
                let rest = &anchor[tag_end..];
                let end = rest.find("</a>").unwrap_or(rest.len().min(200));
                Some(strip_tags(&rest[..end]))
            })
            .unwrap_or_else(|| slug.clone());
        if !out.iter().any(|(s, _)| s == &slug) {
            out.push((slug, title));
        }
    }
    out
}

fn parse_hianime_episodes(html: &str) -> Vec<(i32, String)> {
    let mut out = Vec::new();
    for chunk in html.split("<a").skip(1) {
        let tag_end = chunk.find('>').unwrap_or(chunk.len().min(2000));
        let tag = &chunk[..tag_end];
        if !tag.contains("ep-item") {
            continue;
        }
        let Some(id) = html_attr(tag, "data-id") else {
            continue;
        };
        let Some(number) = html_attr(tag, "data-number").and_then(|n| n.parse::<i32>().ok()) else {
            continue;
        };
        if !id.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        out.push((number, id));
    }
    out
}

fn parse_hianime_servers(html: &str) -> Vec<HiServer> {
    let mut out = Vec::new();
    for chunk in html.split("<div").skip(1) {
        let tag_end = chunk.find('>').unwrap_or(chunk.len().min(4000));
        let tag = &chunk[..tag_end];
        if !tag.contains("server-item") {
            continue;
        }
        let kind = html_attr(tag, "data-type").unwrap_or_default();
        if kind != "sub" && kind != "hsub" {
            continue;
        }
        let Some(name) = html_attr(tag, "data-server-name") else {
            continue;
        };
        let Some(hash) = html_attr(tag, "data-hash") else {
            continue;
        };
        let Some(bytes) = decode_base64(&hash) else {
            continue;
        };
        let Ok(embed) = String::from_utf8(bytes) else {
            continue;
        };
        if embed.starts_with("http://") || embed.starts_with("https://") {
            out.push(HiServer {
                name: name.trim().to_string(),
                embed: embed.trim().to_string(),
            });
        }
    }
    out
}

fn hianime_server_rank(name: &str) -> u8 {
    let n = name.to_ascii_lowercase();
    if n.contains("zoko") {
        if n.contains("stream") {
            2
        } else {
            1
        }
    } else if n.contains("vidplay") || n.contains("vidtube") {
        3
    } else {
        5
    }
}

fn mal_id_from_embed_url(url: &str) -> Option<i64> {
    let idx = url.find("/mal/")?;
    let digits: String = url[idx + 5..]
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse::<i64>().ok().filter(|id| *id > 0)
}

fn extract_window_p(html: &str) -> Option<String> {
    let idx = html.find("window.__P")?;
    let rest = &html[idx + "window.__P".len()..];
    let eq = rest.find('=')?;
    let after_eq = rest[eq + 1..].trim_start();
    let after_quote = after_eq.strip_prefix('"')?;
    let end = after_quote.find('"')?;
    Some(after_quote[..end].to_string())
}

pub fn decode_zoko_blob(blob: &str) -> Option<serde_json::Value> {
    let bytes = decode_base64(blob)?;
    let key = b"otaku-embed-v1";
    let decoded: Vec<u8> = bytes
        .iter()
        .enumerate()
        .map(|(i, b)| b ^ key[i % key.len()])
        .collect();
    let text = String::from_utf8(decoded).ok()?;
    serde_json::from_str(&text).ok()
}

fn parse_number_pair(value: &serde_json::Value) -> Option<(f64, f64)> {
    let obj = value.as_object()?;
    let start = obj
        .get("start")
        .or_else(|| obj.get("startTime"))
        .and_then(|v| v.as_f64())?;
    let end = obj
        .get("end")
        .or_else(|| obj.get("endTime"))
        .and_then(|v| v.as_f64())?;
    if end > start && start >= 0.0 {
        Some((start, end))
    } else {
        None
    }
}

fn parse_subtitle_array(value: Option<&serde_json::Value>) -> Vec<RawSubtitle> {
    let Some(items) = value.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        if let Some(kind) = obj.get("kind").and_then(|v| v.as_str()) {
            if kind != "captions" && kind != "subtitles" {
                continue;
            }
        }
        let url = ["src", "url", "file", "link"]
            .iter()
            .find_map(|key| obj.get(*key).and_then(|v| v.as_str()))
            .unwrap_or("")
            .trim()
            .to_string();
        if url.is_empty() {
            continue;
        }
        let lang = ["lang", "language", "srclang", "sublanguage"]
            .iter()
            .find_map(|key| obj.get(*key).and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string();
        let label = ["label", "name", "title"]
            .iter()
            .find_map(|key| obj.get(*key).and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string();
        let default = obj
            .get("default")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        out.push(RawSubtitle {
            url,
            lang,
            label,
            default,
        });
    }
    out
}

async fn http_get_text(
    http: &Client,
    url: &str,
    referer: Option<&str>,
    origin: Option<&str>,
    xhr: bool,
) -> Result<String, String> {
    let mut req = http.get(url).timeout(Duration::from_secs(12));
    if let Some(r) = referer {
        req = req.header(reqwest::header::REFERER, r);
    }
    if let Some(o) = origin {
        req = req.header(reqwest::header::ORIGIN, o);
    }
    if xhr {
        req = req.header("X-Requested-With", "XMLHttpRequest");
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("http request failed: {}", e.without_url()))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("http status {}", status.as_u16()));
    }
    resp.text()
        .await
        .map_err(|_| "http body read failed".to_string())
}

async fn http_get_json(
    http: &Client,
    url: &str,
    referer: Option<&str>,
    origin: Option<&str>,
) -> Result<serde_json::Value, String> {
    let text = http_get_text(http, url, referer, origin, false).await?;
    serde_json::from_str(&text).map_err(|_| "invalid json response".to_string())
}

fn hianime_embed_headers(embed_url: &str) -> (String, String) {
    let origin = url_origin(embed_url);
    let referer = format!("{}/", origin.trim_end_matches('/'));
    (referer, origin)
}

async fn resolve_hianime_embed(
    http: &Client,
    embed_url: &str,
    site_base: &str,
) -> Result<EmbedResult, String> {
    let origin = url_origin(embed_url);
    let host = origin.to_ascii_lowercase();
    let site_referer = format!("{}/", site_base.trim_end_matches('/'));
    let (stream_referer, stream_origin) = hianime_embed_headers(embed_url);
    let mal_id = mal_id_from_embed_url(embed_url);

    if host.contains("zokoanime") {
        let html = http_get_text(http, embed_url, Some(&site_referer), None, false).await?;
        let blob = extract_window_p(&html).ok_or_else(|| "zoko config missing".to_string())?;
        let cfg = decode_zoko_blob(&blob).ok_or_else(|| "zoko config decode failed".to_string())?;
        let stream_url = cfg
            .get("src")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| cfg.get("backup_src").and_then(|v| v.as_str()))
            .ok_or_else(|| "zoko stream missing".to_string())?
            .trim()
            .to_string();
        if !stream_url.starts_with("http://") && !stream_url.starts_with("https://") {
            return Err("zoko stream url invalid".into());
        }
        let is_hls = stream_url.contains(".m3u8")
            || stream_url.contains("master.txt")
            || stream_url.contains("hls.php");
        let subtitles = parse_subtitle_array(cfg.get("subtitles"));
        let skip = cfg.get("skip");
        let intro = skip
            .and_then(|s| s.get("intro"))
            .and_then(parse_number_pair);
        let outro = skip
            .and_then(|s| s.get("outro"))
            .and_then(parse_number_pair);
        let _ = (stream_referer, stream_origin);
        return Ok(EmbedResult {
            stream_url,
            is_hls,
            subtitles,
            intro,
            outro,
            mal_id,
        });
    }

    // Generic player embed (VidPlay/VidTube/MegaPlay style).
    let html = http_get_text(http, embed_url, Some(&site_referer), None, false).await?;
    let data_id = first_html_attr(&html, "data-id")
        .filter(|v| v.bytes().all(|b| b.is_ascii_digit()))
        .ok_or_else(|| "embed id missing".to_string())?;
    let cut = if embed_url.to_ascii_lowercase().contains("/dub") {
        "dub"
    } else {
        "sub"
    };
    let path = if host.contains("megaplay") {
        "/stream/getSourcesNew"
    } else {
        "/stream/getSources"
    };
    let sources_url = format!("{origin}{path}?id={data_id}&type={cut}");
    let mut req = http
        .get(&sources_url)
        .timeout(Duration::from_secs(12))
        .header(reqwest::header::REFERER, embed_url)
        .header("X-Requested-With", "XMLHttpRequest");
    if !origin.is_empty() {
        req = req.header(reqwest::header::ORIGIN, &origin);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("sources request failed: {}", e.without_url()))?;
    if !resp.status().is_success() {
        return Err(format!("sources status {}", resp.status().as_u16()));
    }
    let val: serde_json::Value = resp
        .json()
        .await
        .map_err(|_| "sources json invalid".to_string())?;
    let stream_url = val
        .get("sources")
        .and_then(|s| {
            s.get("file").and_then(|v| v.as_str()).or_else(|| {
                s.as_array()
                    .and_then(|arr| arr.first())
                    .and_then(|f| f.get("file"))
                    .and_then(|v| v.as_str())
            })
        })
        .ok_or_else(|| "sources file missing".to_string())?
        .trim()
        .to_string();
    if !stream_url.starts_with("http://") && !stream_url.starts_with("https://") {
        return Err("sources file invalid".into());
    }
    let is_hls = stream_url.contains(".m3u8") || stream_url.contains("master.txt");
    let subtitles = parse_subtitle_array(val.get("tracks"));
    let _ = (stream_referer, stream_origin);
    Ok(EmbedResult {
        stream_url,
        is_hls,
        subtitles,
        intro: None,
        outro: None,
        mal_id,
    })
}

async fn resolve_hianime(
    http: &Client,
    store: &ExtStore,
    cfg: &AnimeConfig,
    title: &str,
    tmdb_id: i64,
    season: Option<i32>,
    episode: i32,
) -> Result<ProviderResolve, String> {
    let base = cfg.hianime_base.trim_end_matches('/');
    let site_referer = format!("{base}/");
    let season_no = season.unwrap_or(1).max(1);
    let mut queries = Vec::new();
    if season_no > 1 {
        queries.push(format!("{title} Season {season_no}"));
    }
    queries.push(title.trim().to_string());

    let mut slug: Option<String> = None;
    let mut last_error = String::from("hianime search returned no match");
    for query in &queries {
        if query.trim().is_empty() {
            continue;
        }
        let url = format!("{base}/search?keyword={}", url_encode(query.trim()));
        match http_get_text(http, &url, Some(&site_referer), None, false).await {
            Ok(html) => {
                let items = parse_hianime_search(&html);
                if let Some(found) = choose_best_match(&items, query) {
                    slug = Some(found);
                    break;
                }
                last_error = "hianime search returned no match".into();
            }
            Err(e) => {
                last_error = format!("hianime search: {e}");
            }
        }
    }
    let slug = slug.ok_or(last_error)?;
    let numeric_id = slug
        .rsplit('-')
        .next()
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .ok_or_else(|| "hianime slug has no numeric id".to_string())?;
    let watch_referer = format!("{base}/watch/{slug}");

    let list_url = format!("{base}/api/theme/episode/list/{numeric_id}");
    let list_json = http_get_text(http, &list_url, Some(&watch_referer), None, true)
        .await
        .and_then(|t| {
            serde_json::from_str::<serde_json::Value>(&t)
                .map_err(|_| "episode list json invalid".to_string())
        })?;
    let list_html = list_json.get("html").and_then(|v| v.as_str()).unwrap_or("");
    let episodes = parse_hianime_episodes(list_html);
    if episodes.is_empty() {
        return Err("hianime returned no episodes".into());
    }
    let episode_id = episodes
        .iter()
        .find(|(number, _)| *number == episode)
        .or_else(|| if episode == 1 { episodes.first() } else { None })
        .map(|(_, id)| id.clone())
        .ok_or_else(|| format!("hianime episode {episode} not found"))?;

    let servers_url = format!("{base}/api/theme/episode/servers?episodeId={episode_id}");
    let servers_json = http_get_text(http, &servers_url, Some(&watch_referer), None, true)
        .await
        .and_then(|t| {
            serde_json::from_str::<serde_json::Value>(&t)
                .map_err(|_| "servers json invalid".to_string())
        })?;
    let servers_html = servers_json
        .get("html")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let mut servers = parse_hianime_servers(servers_html);
    if servers.is_empty() {
        return Err("hianime returned no sub servers".into());
    }
    servers.sort_by_key(|s| hianime_server_rank(&s.name));

    let mut last_embed_error = String::from("hianime no playable server");
    for server in servers.into_iter().take(4) {
        match resolve_hianime_embed(http, &server.embed, base).await {
            Ok(embed) => {
                let (referer, origin) = hianime_embed_headers(&server.embed);
                let mime_type = if embed.is_hls {
                    "application/vnd.apple.mpegurl".to_string()
                } else {
                    "video/mp4".to_string()
                };
                let token = store
                    .insert(ExtStream {
                        url: embed.stream_url.clone(),
                        referer: Some(referer.clone()),
                        origin: Some(origin.clone()),
                        mime_type: mime_type.clone(),
                        is_hls: embed.is_hls,
                        created_at: now_secs(),
                    })
                    .await;
                let subtitles =
                    proxy_subtitles(store, Some(&referer), Some(&origin), embed.subtitles).await;
                let playback_url = if embed.is_hls {
                    format!("/stream/hls/{token}")
                } else {
                    format!("/stream/ext/{token}")
                };
                let stream = StreamResponse {
                    token,
                    title: format!("HiAnime · {} (SUB)", server.name),
                    description: "HLS via HiAnime".into(),
                    quality: if embed.is_hls {
                        "HLS".into()
                    } else {
                        "MP4".into()
                    },
                    mime_type,
                    size_bytes: 0,
                    file_name: format!(
                        "hianime_{tmdb_id}_s{season_no}_e{episode}.{}",
                        if embed.is_hls { "m3u8" } else { "mp4" }
                    ),
                    playback_url,
                    subtitles_url: None,
                    provider: Some("hianime".into()),
                    kind: None,
                    is_hls: embed.is_hls,
                    subtitles,
                    skip_times: None,
                    cache_token: None,
                    cache_playback_url: None,
                };
                return Ok(ProviderResolve {
                    provider: "hianime".into(),
                    streams: vec![stream],
                    intro: embed.intro,
                    outro: embed.outro,
                    mal_id: embed.mal_id,
                });
            }
            Err(e) => {
                last_embed_error = format!("hianime embed ({}): {e}", server.name);
            }
        }
    }
    Err(last_embed_error)
}

// ---- AllAnime provider (ani-cli fallback) ---------------------------------

const ALLANIME_SEARCH_GQL: &str = "query( $search: SearchInput $limit: Int $page: Int $translationType: VaildTranslationTypeEnumType $countryOrigin: VaildCountryOriginEnumType ) { shows( search: $search limit: $limit page: $page translationType: $translationType countryOrigin: $countryOrigin ) { edges { _id name availableEpisodes __typename } }}";
const ALLANIME_EPISODE_GQL: &str = "query ($showId: String!, $translationType: VaildTranslationTypeEnumType!, $episodeString: String!) { episode( showId: $showId translationType: $translationType episodeString: $episodeString ) { episodeString sourceUrls }}";

fn allanime_origin(referer: &str) -> String {
    url_origin(referer)
}

async fn allanime_get_json(
    http: &Client,
    url: &str,
    cfg: &AnimeConfig,
) -> Result<serde_json::Value, String> {
    let origin = allanime_origin(&cfg.allanime_referer);
    http_get_json(
        http,
        url,
        Some(&cfg.allanime_referer),
        if origin.is_empty() {
            None
        } else {
            Some(&origin)
        },
    )
    .await
}

pub fn decode_allanime_source(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.starts_with('-') {
        let hex_part = trimmed.trim_start_matches('-');
        let bytes = hex_decode(hex_part)?;
        let decoded: Vec<u8> = bytes.into_iter().map(|b| b ^ 0x38).collect();
        String::from_utf8(decoded).ok()
    } else if trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with('/')
    {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn build_allanime_clock_url(cfg: &AnimeConfig, path: &str) -> Option<String> {
    if path.starts_with("http://") || path.starts_with("https://") {
        return Some(path.to_string());
    }
    if !path.contains("clock") {
        return None;
    }
    let fixed = if let Some(pos) = path.find("/clock?") {
        format!(
            "{}{}",
            &path[..pos],
            path[pos..].replacen("/clock?", "/clock.json?", 1)
        )
    } else {
        path.to_string()
    };
    let host = cfg.allanime_clock_host.trim_end_matches('/');
    if fixed.starts_with('/') {
        Some(format!("{host}{fixed}"))
    } else {
        Some(format!("{host}/{fixed}"))
    }
}

fn gf_mul(mut a: u8, mut b: u8) -> u8 {
    let mut p = 0u8;
    for _ in 0..8 {
        if b & 1 != 0 {
            p ^= a;
        }
        let hi = a & 0x80;
        a <<= 1;
        if hi != 0 {
            a ^= 0x1b;
        }
        b >>= 1;
    }
    p
}

fn gf_inv(a: u8) -> u8 {
    if a == 0 {
        return 0;
    }
    let mut result = 1u8;
    let mut base = a;
    let mut exp = 254u8;
    while exp > 0 {
        if exp & 1 == 1 {
            result = gf_mul(result, base);
        }
        base = gf_mul(base, base);
        exp >>= 1;
    }
    result
}

fn aes_sbox(x: u8) -> u8 {
    let inv = gf_inv(x);
    inv ^ inv.rotate_left(1) ^ inv.rotate_left(2) ^ inv.rotate_left(3) ^ inv.rotate_left(4) ^ 0x63
}

fn aes_sub_word(word: [u8; 4]) -> [u8; 4] {
    [
        aes_sbox(word[0]),
        aes_sbox(word[1]),
        aes_sbox(word[2]),
        aes_sbox(word[3]),
    ]
}

fn aes_rot_word(word: [u8; 4]) -> [u8; 4] {
    [word[1], word[2], word[3], word[0]]
}

fn aes_xtime(x: u8) -> u8 {
    let hi = x & 0x80;
    let shifted = x << 1;
    if hi != 0 {
        shifted ^ 0x1b
    } else {
        shifted
    }
}

fn aes256_expand_key(key: &[u8; 32]) -> [[u8; 4]; 60] {
    let mut w = [[0u8; 4]; 60];
    for i in 0..8 {
        w[i] = [key[4 * i], key[4 * i + 1], key[4 * i + 2], key[4 * i + 3]];
    }
    let mut rcon = 1u8;
    for i in 8..60 {
        let mut temp = w[i - 1];
        if i % 8 == 0 {
            temp = aes_sub_word(aes_rot_word(temp));
            temp[0] ^= rcon;
            rcon = aes_xtime(rcon);
        } else if i % 8 == 4 {
            temp = aes_sub_word(temp);
        }
        for j in 0..4 {
            w[i][j] = w[i - 8][j] ^ temp[j];
        }
    }
    w
}

/// AES-256 single-block encryption (used only for AllAnime's CTR decryption).
pub fn aes256_encrypt_block(key: &[u8; 32], block: &[u8; 16]) -> [u8; 16] {
    let w = aes256_expand_key(key);
    let mut state = *block;
    let add_round_key = |state: &mut [u8; 16], round: usize| {
        for col in 0..4 {
            for row in 0..4 {
                state[row + 4 * col] ^= w[round * 4 + col][row];
            }
        }
    };
    add_round_key(&mut state, 0);
    for round in 1..=13 {
        for b in state.iter_mut() {
            *b = aes_sbox(*b);
        }
        let old = state;
        for row in 0..4 {
            for col in 0..4 {
                state[row + 4 * col] = old[row + 4 * ((col + row) % 4)];
            }
        }
        for col in 0..4 {
            let a0 = state[4 * col];
            let a1 = state[4 * col + 1];
            let a2 = state[4 * col + 2];
            let a3 = state[4 * col + 3];
            state[4 * col] = aes_xtime(a0) ^ (aes_xtime(a1) ^ a1) ^ a2 ^ a3;
            state[4 * col + 1] = a0 ^ aes_xtime(a1) ^ (aes_xtime(a2) ^ a2) ^ a3;
            state[4 * col + 2] = a0 ^ a1 ^ aes_xtime(a2) ^ (aes_xtime(a3) ^ a3);
            state[4 * col + 3] = (aes_xtime(a0) ^ a0) ^ a1 ^ a2 ^ aes_xtime(a3);
        }
        add_round_key(&mut state, round);
    }
    for b in state.iter_mut() {
        *b = aes_sbox(*b);
    }
    let old = state;
    for row in 0..4 {
        for col in 0..4 {
            state[row + 4 * col] = old[row + 4 * ((col + row) % 4)];
        }
    }
    add_round_key(&mut state, 14);
    state
}

fn aes256_ctr_decrypt(key: &[u8; 32], iv: &[u8; 12], start_counter: u32, data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len());
    let mut counter = start_counter;
    let mut offset = 0usize;
    while offset < data.len() {
        let mut block = [0u8; 16];
        block[..12].copy_from_slice(iv);
        block[12..].copy_from_slice(&counter.to_be_bytes());
        let stream = aes256_encrypt_block(key, &block);
        let n = (data.len() - offset).min(16);
        for i in 0..n {
            out.push(data[offset + i] ^ stream[i]);
        }
        offset += n;
        counter = counter.wrapping_add(1);
    }
    out
}

/// Decrypt AllAnime's base64 `tobeparsed` blob (AES-256-CTR, ani-cli parity).
pub fn decrypt_allanime_blob(blob: &str) -> Option<String> {
    let raw = decode_base64(blob)?;
    if raw.len() <= 1 + 12 + 16 {
        return None;
    }
    let mut iv = [0u8; 12];
    iv.copy_from_slice(&raw[1..13]);
    let ciphertext = &raw[13..raw.len() - 16];
    let key: [u8; 32] = Sha256::digest(b"Xot36i3lK3:v1").into();
    let plain = aes256_ctr_decrypt(&key, &iv, 2, ciphertext);
    String::from_utf8(plain).ok()
}

struct AllAnimeSource {
    url: String,
    name: String,
    priority: i64,
}

fn parse_allanime_source_array(value: &serde_json::Value) -> Vec<AllAnimeSource> {
    let Some(arr) = value.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let url = obj
            .get("sourceUrl")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if url.is_empty() {
            continue;
        }
        let name = obj
            .get("sourceName")
            .and_then(|v| v.as_str())
            .unwrap_or("AllAnime")
            .trim()
            .to_string();
        let priority = obj.get("priority").and_then(|v| v.as_i64()).unwrap_or(0);
        out.push(AllAnimeSource {
            url,
            name,
            priority,
        });
    }
    out
}

fn extract_allanime_sources(val: &serde_json::Value) -> Vec<AllAnimeSource> {
    for ptr in ["/data/episode/sourceUrls", "/episode/sourceUrls"] {
        if let Some(v) = val.pointer(ptr) {
            if let Some(s) = v.as_str() {
                if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(s) {
                    let sources = parse_allanime_source_array(&parsed);
                    if !sources.is_empty() {
                        return sources;
                    }
                }
            }
            let sources = parse_allanime_source_array(v);
            if !sources.is_empty() {
                return sources;
            }
        }
    }
    let blob = val
        .pointer("/data/tobeparsed")
        .or_else(|| val.pointer("/tobeparsed"))
        .and_then(|v| v.as_str());
    if let Some(blob) = blob {
        if let Some(plain) = decrypt_allanime_blob(blob) {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&plain) {
                for ptr in ["/episode/sourceUrls", "/data/episode/sourceUrls"] {
                    if let Some(v) = parsed.pointer(ptr) {
                        let sources = parse_allanime_source_array(v);
                        if !sources.is_empty() {
                            return sources;
                        }
                    }
                }
            }
        }
    }
    Vec::new()
}

struct AllAnimeCandidate {
    url: String,
    is_hls: bool,
    quality: String,
    subtitles: Vec<RawSubtitle>,
}

async fn resolve_allanime_source(
    http: &Client,
    cfg: &AnimeConfig,
    source: &AllAnimeSource,
) -> Result<Vec<AllAnimeCandidate>, String> {
    let decoded =
        decode_allanime_source(&source.url).ok_or_else(|| "invalid source url".to_string())?;
    if decoded.starts_with("http://") || decoded.starts_with("https://") {
        let is_hls = decoded.contains(".m3u8");
        return Ok(vec![AllAnimeCandidate {
            url: decoded,
            is_hls,
            quality: if is_hls { "HLS".into() } else { "MP4".into() },
            subtitles: Vec::new(),
        }]);
    }
    let clock_url = build_allanime_clock_url(cfg, &decoded)
        .ok_or_else(|| "unsupported source path".to_string())?;
    let origin = allanime_origin(&cfg.allanime_referer);
    let clock_text = http_get_text(
        http,
        &clock_url,
        Some(&cfg.allanime_referer),
        if origin.is_empty() {
            None
        } else {
            Some(&origin)
        },
        false,
    )
    .await?;
    let val: serde_json::Value =
        serde_json::from_str(&clock_text).map_err(|_| "clock json invalid".to_string())?;
    let top_subs = parse_subtitle_array(val.get("subtitles"));
    let mut out = Vec::new();
    if let Some(links) = val.get("links").and_then(|v| v.as_array()) {
        for link in links {
            let Some(obj) = link.as_object() else {
                continue;
            };
            let raw_url = ["link", "src", "url"]
                .iter()
                .find_map(|k| obj.get(*k).and_then(|v| v.as_str()))
                .unwrap_or("")
                .trim();
            if raw_url.is_empty() {
                continue;
            }
            let abs = resolve_relative_url(&clock_url, raw_url);
            let is_hls =
                obj.get("hls").and_then(|v| v.as_bool()).unwrap_or(false) || abs.contains(".m3u8");
            let quality = obj
                .get("resolutionStr")
                .or_else(|| obj.get("quality"))
                .or_else(|| obj.get("label"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| if is_hls { "HLS".into() } else { "MP4".into() });
            let mut subtitles = top_subs.clone();
            subtitles.extend(parse_subtitle_array(obj.get("subtitles")));
            out.push(AllAnimeCandidate {
                url: abs,
                is_hls,
                quality,
                subtitles,
            });
        }
    }
    if out.is_empty() {
        return Err("clock returned no links".into());
    }
    // Prefer HLS links, then higher numeric resolution.
    out.sort_by(|a, b| {
        b.is_hls
            .cmp(&a.is_hls)
            .then_with(|| quality_rank(&b.quality).cmp(&quality_rank(&a.quality)))
    });
    Ok(out)
}

fn quality_rank(label: &str) -> u32 {
    label
        .chars()
        .filter(|c| c.is_ascii_digit())
        .collect::<String>()
        .parse::<u32>()
        .unwrap_or(0)
}

async fn resolve_allanime(
    http: &Client,
    store: &ExtStore,
    cfg: &AnimeConfig,
    title: &str,
    tmdb_id: i64,
    season: Option<i32>,
    episode: i32,
) -> Result<ProviderResolve, String> {
    let api = cfg.allanime_api.trim();
    let season_no = season.unwrap_or(1).max(1);
    let mut queries = Vec::new();
    if season_no > 1 {
        queries.push(format!("{title} Season {season_no}"));
    }
    queries.push(title.trim().to_string());
    let mut show: Option<String> = None;
    let mut last_error = String::from("allanime search returned no match");
    for query in &queries {
        if query.trim().is_empty() {
            continue;
        }
        let vars = serde_json::json!({
            "search": { "allowAdult": false, "allowUnknown": false, "query": query.trim() },
            "limit": 40,
            "page": 1,
            "translationType": "sub",
            "countryOrigin": "ALL"
        });
        let url = format!(
            "{api}?variables={}&query={}",
            url_encode(&vars.to_string()),
            url_encode(ALLANIME_SEARCH_GQL)
        );
        match allanime_get_json(http, &url, cfg).await {
            Ok(val) => {
                let mut items = Vec::new();
                if let Some(edges) = val.pointer("/data/shows/edges").and_then(|v| v.as_array()) {
                    for edge in edges {
                        let id = edge.get("_id").and_then(|v| v.as_str()).unwrap_or("");
                        let name = edge.get("name").and_then(|v| v.as_str()).unwrap_or("");
                        if !id.is_empty() {
                            items.push((id.to_string(), name.to_string()));
                        }
                    }
                }
                if let Some(found) = choose_best_match(&items, query) {
                    show = Some(found);
                    break;
                }
                last_error = "allanime search returned no match".into();
            }
            Err(e) => {
                last_error = format!("allanime search: {e}");
            }
        }
    }
    let show_id = show.ok_or(last_error)?;
    let vars = serde_json::json!({
        "showId": show_id,
        "translationType": "sub",
        "episodeString": episode.to_string()
    });
    let extensions = serde_json::json!({
        "persistedQuery": { "version": 1, "sha256Hash": cfg.allanime_episode_hash }
    });
    let apq_url = format!(
        "{api}?variables={}&extensions={}",
        url_encode(&vars.to_string()),
        url_encode(&extensions.to_string())
    );
    let mut val = allanime_get_json(http, &apq_url, cfg).await?;
    let mut sources = extract_allanime_sources(&val);
    if sources.is_empty() {
        let full_url = format!(
            "{api}?variables={}&query={}",
            url_encode(&vars.to_string()),
            url_encode(ALLANIME_EPISODE_GQL)
        );
        if let Ok(retry) = allanime_get_json(http, &full_url, cfg).await {
            val = retry;
            sources = extract_allanime_sources(&val);
        }
    }
    if sources.is_empty() {
        return Err("allanime returned no sources".into());
    }
    sources.sort_by(|a, b| b.priority.cmp(&a.priority));
    let referer = cfg.allanime_referer.clone();
    let origin = allanime_origin(&referer);
    let mut streams = Vec::new();
    let max_sources = sources.len().min(4);
    for source in sources.into_iter().take(max_sources) {
        let candidates = match resolve_allanime_source(http, cfg, &source).await {
            Ok(c) => c,
            Err(_) => continue,
        };
        for candidate in candidates.into_iter().take(3) {
            let mime_type = if candidate.is_hls {
                "application/vnd.apple.mpegurl".to_string()
            } else {
                "video/mp4".to_string()
            };
            let token = store
                .insert(ExtStream {
                    url: candidate.url.clone(),
                    referer: Some(referer.clone()),
                    origin: if origin.is_empty() {
                        None
                    } else {
                        Some(origin.clone())
                    },
                    mime_type: mime_type.clone(),
                    is_hls: candidate.is_hls,
                    created_at: now_secs(),
                })
                .await;
            let subtitles = proxy_subtitles(
                store,
                Some(&referer),
                if origin.is_empty() {
                    None
                } else {
                    Some(&origin)
                },
                candidate.subtitles,
            )
            .await;
            let playback_url = if candidate.is_hls {
                format!("/stream/hls/{token}")
            } else {
                format!("/stream/ext/{token}")
            };
            streams.push(StreamResponse {
                token,
                title: format!("AllAnime · {} ({})", source.name, candidate.quality),
                description: "ani-cli / AllAnime".into(),
                quality: candidate.quality.clone(),
                mime_type,
                size_bytes: 0,
                file_name: format!(
                    "allanime_{tmdb_id}_s{season_no}_e{episode}.{}",
                    if candidate.is_hls { "m3u8" } else { "mp4" }
                ),
                playback_url,
                subtitles_url: None,
                provider: Some("allanime".into()),
                kind: None,
                is_hls: candidate.is_hls,
                subtitles,
                skip_times: None,
                cache_token: None,
                cache_playback_url: None,
            });
            if streams.len() >= 4 {
                break;
            }
        }
        if !streams.is_empty() {
            break;
        }
    }
    if streams.is_empty() {
        return Err("allanime sources were not playable".into());
    }
    Ok(ProviderResolve {
        provider: "allanime".into(),
        streams,
        intro: None,
        outro: None,
        mal_id: None,
    })
}

// ---- Normalized anime stream response --------------------------------------

#[derive(Clone, Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AnimeStreamsResult {
    pub provider_used: String,
    pub stream_url: Option<String>,
    #[serde(rename = "type")]
    pub media_type: Option<String>,
    pub subtitles: Vec<SubtitleTrack>,
    pub skip_times: SkipTimes,
    pub mal_id: Option<i64>,
    pub streams: Vec<StreamResponse>,
}

async fn provider_skip_times(intro: Option<(f64, f64)>, outro: Option<(f64, f64)>) -> SkipTimes {
    let mut out = SkipTimes::default();
    if let Some((start, end)) = intro {
        if end > start && start >= 0.0 {
            out.intro_start = Some(start);
            out.intro_end = Some(end);
        }
    }
    if let Some((start, end)) = outro {
        if end > start && start >= 0.0 {
            out.outro_start = Some(start);
            out.outro_end = Some(end);
        }
    }
    out
}

/// Resolve anime streams from the AnimesFHD Stremio-compatible manifest.
/// Deliberately has no fallback: the caller must surface an unavailable
/// AnimesFHD result instead of silently switching providers.
pub async fn resolve_anime_streams(
    http: &Client,
    store: &ExtStore,
    cfg: &AnimeConfig,
    logs: &LogStore,
    tmdb_id: i64,
    title: Option<&str>,
    _imdb_id: Option<&str>,
    season: Option<i32>,
    episode: i32,
) -> AnimeStreamsResult {
    let clean_title = title.unwrap_or("").trim().to_string();
    let episode = if episode <= 0 { 1 } else { episode };
    let selected = resolve_animesfhd(
        http,
        store,
        &cfg.animesfhd_manifest_url,
        &clean_title,
        season,
        episode,
    )
    .await;
    let selected = match selected {
        Ok(value) => {
            logs.info(
                "anime_provider_success",
                Some("animesfhd"),
                Some(&format!(
                    "tmdb_id={tmdb_id} streams={}",
                    value.streams.len()
                )),
            );
            Some(value)
        }
        Err(error) => {
            logs.warn("anime_provider_failed", Some("animesfhd"), Some(&error));
            None
        }
    };
    let Some(mut selected) = selected else {
        logs.warn(
            "anime_provider_unavailable",
            Some("animesfhd"),
            Some(&format!("tmdb_id={tmdb_id} episode={episode}")),
        );
        return AnimeStreamsResult {
            provider_used: "none".into(),
            ..Default::default()
        };
    };

    let final_skip = provider_skip_times(selected.intro, selected.outro).await;
    for stream in selected.streams.iter_mut() {
        stream.skip_times = Some(final_skip.clone());
    }
    let stream_url = selected.streams.first().map(|s| s.playback_url.clone());
    let media_type = (!selected.streams.is_empty()).then(|| "mp4".to_string());
    AnimeStreamsResult {
        provider_used: selected.provider,
        stream_url,
        media_type,
        subtitles: Vec::new(),
        skip_times: final_skip,
        mal_id: selected.mal_id,
        streams: selected.streams,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subtitle_language_normalization_prefers_pt_br() {
        assert_eq!(
            normalize_subtitle_lang("pt-br", "Português (Brasil)"),
            "pt-BR"
        );
        assert_eq!(normalize_subtitle_lang("", "Brazilian Portuguese"), "pt-BR");
        assert_eq!(normalize_subtitle_lang("pt", "Portuguese"), "pt-BR");
        assert_eq!(
            normalize_subtitle_lang("pt-PT", "Português (Portugal)"),
            "pt-PT"
        );
        assert_eq!(normalize_subtitle_lang("en", "English"), "en");
        assert_eq!(normalize_subtitle_lang("es", "Español"), "es");
        assert_eq!(normalize_subtitle_lang("", ""), "und");
    }

    #[test]
    fn subtitles_sort_pt_br_first_and_mark_default() {
        let tracks = vec![
            SubtitleTrack {
                url: "/stream/vtt/e".into(),
                lang: "en".into(),
                label: "English".into(),
                default: true,
            },
            SubtitleTrack {
                url: "/stream/vtt/s".into(),
                lang: "es".into(),
                label: "Español".into(),
                default: false,
            },
            SubtitleTrack {
                url: "/stream/vtt/pp".into(),
                lang: "pt-PT".into(),
                label: "Português (Portugal)".into(),
                default: false,
            },
            SubtitleTrack {
                url: "/stream/vtt/pb".into(),
                lang: "pt-BR".into(),
                label: "Português".into(),
                default: false,
            },
        ];
        let sorted = sort_subtitles(tracks);
        assert_eq!(sorted[0].lang, "pt-BR");
        assert!(sorted[0].default);
        assert_eq!(sorted[1].lang, "pt-PT");
        assert_eq!(sorted[2].lang, "es");
        assert_eq!(sorted[3].lang, "en");
        assert!(sorted[1..].iter().all(|t| !t.default));
    }

    #[test]
    fn aniskip_maps_op_ed_to_intro_outro() {
        let resp = SkipTimesResponse {
            found: true,
            op: Some(SkipInterval {
                start_time: 1.0,
                end_time: 102.0,
            }),
            ed: Some(SkipInterval {
                start_time: 1280.0,
                end_time: 1370.0,
            }),
            normalized: SkipTimes::default(),
        };
        let skip = resp.skip_times();
        assert_eq!(skip.intro_start, Some(1.0));
        assert_eq!(skip.intro_end, Some(102.0));
        assert_eq!(skip.outro_start, Some(1280.0));
        assert_eq!(skip.outro_end, Some(1370.0));
        let json = serde_json::to_value(&skip).unwrap();
        assert!(json.get("introStart").is_some());
        assert!(json.get("introEnd").is_some());
        assert_eq!(json["introStart"], 1.0);
    }

    #[test]
    fn base64_decoder_handles_padding_and_urlsafe() {
        assert_eq!(decode_base64("aGVsbG8=").unwrap(), b"hello");
        assert_eq!(decode_base64("aGVsbG8").unwrap(), b"hello");
        assert_eq!(decode_base64("aGVsbG8_Pw==").unwrap(), b"hello??");
        assert!(decode_base64("a").is_none());
    }

    #[test]
    fn zoko_blob_decodes_and_extracts_fields() {
        let blob = "FFYSGRYPX08KERBdBQtAWwkHBgMAFQMIFEETHgIVEh8QX0sAURBcEgAMXlZNSQZYBxkLEQhIBRNVLxpJGUwLCkBfRl0CHA0GQ0dXQQQPBwlGF1RhAAYVHhJYpscRRUxvBFAcHQ1CVwFHCQcDBVgaRU1OBwoZXgBBQBYWTlQLTRwVHwVeX0JNDQheWFQXFQwbGUhKHRZLElkCExJYGkkZTAsKQF9GSBgTQ1YNChdICU9YRyFDEV0GBwlJWQ8BCAQEEUECE1UAEx4QAUceEAZGF1RZGwARGE8CSgUOFkpIDlACBA0OWkgLQxQREA8LbENWEgAcXUdXGUcNQwJDAFZbEFdeEQwQEUYXRwNDVgQFEQ9fXFJXGQFUXhoAEwRXFwsYDgkZUA==";
        let cfg = decode_zoko_blob(blob).expect("zoko config");
        assert_eq!(cfg["src"], "https://hls.example/master.m3u8?v=1");
        let subs = parse_subtitle_array(cfg.get("subtitles"));
        assert_eq!(subs.len(), 2);
        let intro = cfg
            .get("skip")
            .and_then(|s| s.get("intro"))
            .and_then(parse_number_pair);
        assert_eq!(intro, Some((12.0, 102.0)));
        let outro = cfg
            .get("skip")
            .and_then(|s| s.get("outro"))
            .and_then(parse_number_pair);
        assert_eq!(outro, None);
        let tracks: Vec<SubtitleTrack> = subs
            .into_iter()
            .map(|s| SubtitleTrack {
                url: s.url.clone(),
                lang: normalize_subtitle_lang(&s.lang, &s.label),
                label: s.label,
                default: s.default,
            })
            .collect();
        let sorted = sort_subtitles(tracks);
        assert_eq!(sorted[0].lang, "pt-BR");
        assert!(sorted[0].default);
    }

    #[test]
    fn hianime_search_parser_finds_slug_and_title() {
        let html = r#"<div class="film_list-wrap"><div class="flw-item"><div class="film-poster"></div><div class="film-detail"><h3 class="film-name"><a href="https://hianime.fm/watch/naruto-1335" title="Naruto" class="dynamic-name">Naruto</a></h3></div></div><div class="film-detail"><h3 class="film-name"><a href="/watch/boruto-naruto-next-generations-650" title="Boruto: Naruto Next Generations">Boruto</a></h3></div></div>"#;
        let items = parse_hianime_search(html);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].0, "naruto-1335");
        assert_eq!(items[0].1, "Naruto");
        assert_eq!(items[1].0, "boruto-naruto-next-generations-650");
        assert_eq!(
            choose_best_match(&items, "Naruto").as_deref(),
            Some("naruto-1335")
        );
        assert_eq!(
            choose_best_match(&items, "Boruto Naruto Next Generations").as_deref(),
            Some("boruto-naruto-next-generations-650")
        );
    }

    #[test]
    fn hianime_episode_and_server_parsers() {
        let ep_html = r#"<div class="seasons-block"><a title="Episode 1" class="ssl-item ep-item" data-number="1" data-id="22676" href="/watch/naruto-1335?ep=22676"></a><a class="ssl-item ep-item" data-number="2" data-id="22677" href="/watch/naruto-1335?ep=22677"></a></div>"#;
        let eps = parse_hianime_episodes(ep_html);
        assert_eq!(
            eps,
            vec![(1, "22676".to_string()), (2, "22677".to_string())]
        );
        let zoko = "https://zokoanime.video/stream/mal/20/1/sub";
        let hash = {
            // base64 of zoko URL (standard alphabet)
            let table = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
            let bytes = zoko.as_bytes();
            let mut out = String::new();
            for chunk in bytes.chunks(3) {
                let b = [
                    chunk[0],
                    *chunk.get(1).unwrap_or(&0),
                    *chunk.get(2).unwrap_or(&0),
                ];
                out.push(table[(b[0] >> 2) as usize] as char);
                out.push(table[(((b[0] & 0x03) << 4) | (b[1] >> 4)) as usize] as char);
                if chunk.len() > 1 {
                    out.push(table[(((b[1] & 0x0f) << 2) | (b[2] >> 6)) as usize] as char);
                } else {
                    out.push('=');
                }
                if chunk.len() > 2 {
                    out.push(table[(b[2] & 0x3f) as usize] as char);
                } else {
                    out.push('=');
                }
            }
            out
        };
        let srv_html = format!(
            r#"<div class="item server-item" data-type="sub" data-server-name="ZokoAnime" data-hash="{hash}"></div><div class="item server-item" data-type="dub" data-server-name="ZokoAnime" data-hash="{hash}"></div>"#
        );
        let servers = parse_hianime_servers(&srv_html);
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0].name, "ZokoAnime");
        assert_eq!(servers[0].embed, zoko);
        assert_eq!(mal_id_from_embed_url(zoko), Some(20));
    }

    #[test]
    fn aes256_block_matches_fips_197_vector() {
        let key: [u8; 32] = [
            0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d,
            0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b,
            0x1c, 0x1d, 0x1e, 0x1f,
        ];
        let plain: [u8; 16] = [
            0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd,
            0xee, 0xff,
        ];
        let out = aes256_encrypt_block(&key, &plain);
        assert_eq!(hex::encode(out), "8ea2b7ca516745bfeafc49904b496089");
    }

    #[test]
    fn allanime_blob_decrypts_to_source_urls() {
        let blob = "AQABAgMEBQYHCAkKCw/k3QdUZIc5wIflWKnNrBJlDJDvuoUtnAhztwaZ0MPdc+7LPU0ghlgl2LJtaJt9ZeWWx91oUyLx2AKidxPk3qifC+O7EoWTGP1jRIapnNfAiL2eGDv95orge8EAAAAAAAAAAAAAAAAAAAAA";
        let plain = decrypt_allanime_blob(blob).expect("allanime plaintext");
        assert!(plain.contains("--79557a59"));
        assert!(plain.contains("\"episode\""));
        let val: serde_json::Value = serde_json::from_str(&plain).unwrap();
        let sources = parse_allanime_source_array(val.pointer("/episode/sourceUrls").unwrap());
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].url, "--79557a59");
        assert_eq!(sources[0].priority, 1);
    }

    #[test]
    fn allanime_source_decode_and_clock_url() {
        assert_eq!(
            decode_allanime_source("--79557a59").as_deref(),
            Some("AmBa")
        );
        assert_eq!(decode_allanime_source("-79557a59").as_deref(), Some("AmBa"));
        assert_eq!(decode_allanime_source("-zz"), None);
        let cfg = AnimeConfig::default();
        assert_eq!(
            build_allanime_clock_url(&cfg, "/apivtwo/clock?id=abc").as_deref(),
            Some("https://allanime.day/apivtwo/clock.json?id=abc")
        );
        assert_eq!(
            build_allanime_clock_url(&cfg, "/apivtwo/clock.json?id=abc").as_deref(),
            Some("https://allanime.day/apivtwo/clock.json?id=abc")
        );
        assert_eq!(build_allanime_clock_url(&cfg, "/other/path"), None);
    }

    #[test]
    fn vtt_normalizer_passes_vtt_and_converts_srt() {
        let vtt = "\u{feff}WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhi\n";
        assert_eq!(
            normalize_vtt(vtt),
            "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhi\n"
        );
        let srt = "1\n00:00:01,000 --> 00:00:02,000\nOlá\n";
        let out = normalize_vtt(srt);
        assert!(out.starts_with("WEBVTT"));
        assert!(out.contains("00:00:01.000 --> 00:00:02.000"));
        assert!(!out.contains("00:00:01,000"));
    }

    #[test]
    fn hls_rewrite_proxies_variants_segments_and_uri_attrs() {
        let secret = [7u8; 32];
        let token = "0123456789abcdef";
        let body = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXTINF:6.0,\nseg-1.ts\n#EXT-X-STREAM-INF:BANDWIDTH=1\n360/index.m3u8\n";
        let base = "https://cdn.example/path/master.m3u8?x=1";
        let rewritten = rewrite_m3u8(body, base, token, &secret);
        assert!(rewritten.contains("URI=\"0123456789abcdef?u="));
        assert!(
            rewritten.contains("0123456789abcdef?u=https%3A%2F%2Fcdn.example%2Fpath%2Fseg-1.ts&s=")
        );
        assert!(rewritten
            .contains("0123456789abcdef?u=https%3A%2F%2Fcdn.example%2Fpath%2F360%2Findex.m3u8&s="));
        let seg_url = "https://cdn.example/path/seg-1.ts";
        let sig = sign_url(&secret, token, seg_url);
        assert!(verify_url_sig(&secret, token, seg_url, &sig));
        assert!(!verify_url_sig(
            &secret,
            token,
            "https://cdn.example/path/other.ts",
            &sig
        ));
    }

    #[test]
    fn relative_url_resolution_and_origin_helpers() {
        let base = "https://cdn.example/a/b/master.m3u8?x=1";
        assert_eq!(
            resolve_relative_url(base, "seg.ts"),
            "https://cdn.example/a/b/seg.ts"
        );
        assert_eq!(
            resolve_relative_url(base, "/abs/key.bin"),
            "https://cdn.example/abs/key.bin"
        );
        assert_eq!(
            resolve_relative_url(base, "//other.example/x.ts"),
            "https://other.example/x.ts"
        );
        assert_eq!(
            url_origin("https://zokoanime.video/stream/mal/20/1/sub?x=1"),
            "https://zokoanime.video"
        );
    }

    #[test]
    fn allanime_sources_extract_both_plaintext_and_encrypted() {
        let plain = serde_json::json!({
            "data": {"episode": {"sourceUrls": [{"sourceUrl": "--79557a59", "sourceName": "Default", "priority": 2}]}}
        });
        let sources = extract_allanime_sources(&plain);
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].name, "Default");
        let encrypted = serde_json::json!({
            "data": {"tobeparsed": "AQABAgMEBQYHCAkKCw/k3QdUZIc5wIflWKnNrBJlDJDvuoUtnAhztwaZ0MPdc+7LPU0ghlgl2LJtaJt9ZeWWx91oUyLx2AKidxPk3qifC+O7EoWTGP1jRIapnNfAiL2eGDv95orge8EAAAAAAAAAAAAAAAAAAAAA"}
        });
        let sources = extract_allanime_sources(&encrypted);
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].url, "--79557a59");
    }

    #[test]
    fn normalized_anime_result_serializes_required_keys() {
        let result = AnimeStreamsResult {
            provider_used: "hianime".into(),
            stream_url: Some("/stream/hls/abcdef0123456789".into()),
            media_type: Some("hls".into()),
            subtitles: sort_subtitles(vec![SubtitleTrack {
                url: "/stream/vtt/abcdef0123456789".into(),
                lang: "pt-BR".into(),
                label: "Português".into(),
                default: false,
            }]),
            skip_times: SkipTimes {
                intro_start: Some(1.0),
                intro_end: Some(102.0),
                outro_start: None,
                outro_end: None,
            },
            mal_id: Some(20),
            streams: Vec::new(),
        };
        let json = serde_json::to_value(&result).unwrap();
        assert_eq!(json["providerUsed"], "hianime");
        assert!(json["streamUrl"]
            .as_str()
            .unwrap()
            .starts_with("/stream/hls/"));
        assert_eq!(json["type"], "hls");
        assert_eq!(json["subtitles"][0]["lang"], "pt-BR");
        assert_eq!(json["subtitles"][0]["default"], true);
        assert_eq!(json["skipTimes"]["introStart"], 1.0);
        assert_eq!(json["skipTimes"]["introEnd"], 102.0);
        assert_eq!(json["malId"], 20);
    }

    #[test]
    fn animesfhd_classifies_audio_and_quality() {
        assert_eq!(animesfhd_kind("One Piece 1080p Dublado"), "dub");
        assert_eq!(animesfhd_kind("One Piece PT-BR"), "dub");
        assert_eq!(animesfhd_kind("One Piece Legendado"), "sub");
        assert_eq!(animesfhd_quality("arquivo 1080p"), "1080P");
        assert_eq!(animesfhd_quality("arquivo 4K"), "4K");
    }
}
