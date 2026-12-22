use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use rand::RngCore;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::RwLock;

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

    pub async fn cleanup(&self, max_age_secs: u64) -> usize {
        let cutoff = now_secs().saturating_sub(max_age_secs);
        let mut map = self.inner.write().await;
        let before = map.len();
        map.retain(|_, v| v.created_at >= cutoff);
        let removed = before.saturating_sub(map.len());
        drop(map);
        let mut meta = self.anime_meta.write().await;
        meta.retain(|_, v| v.cached_at >= now_secs().saturating_sub(21600));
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
            description: if is_hls { "HLS PT-BR".into() } else { "MP4 Direto".into() },
            quality: if is_hls { "HLS PT-BR".into() } else { "HD".into() },
            mime_type,
            size_bytes: 0,
            file_name: format!("mgeb_{tmdb_id}_{}.{}", idx + 1, if is_hls { "m3u8" } else { "mp4" }),
            playback_url,
            subtitles_url: None,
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
    let Ok(resp) = http.get(&endpoint).timeout(Duration::from_secs(7)).send().await else {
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
    let eps = media.get("episodes").and_then(|v| v.as_u64()).map(|n| n as u32);
    Some((id, mal_id, eps))
}

pub async fn resolve_anime_meta(
    http: &Client,
    store: &ExtStore,
    query: &str,
    tmdb_id: Option<i64>,
) -> AnimeMeta {
    let clean_q = query.trim();
    let cache_key = format!(
        "{}:{}",
        tmdb_id.unwrap_or(0),
        clean_q.to_lowercase()
    );
    if let Some(cached) = store.get_meta(&cache_key).await {
        return cached;
    }

    let mut miruro_id: Option<String> = None;
    let mut mal_id: Option<i64> = None;
    let mut anilist_id: Option<i64> = None;
    let mut episode_count: Option<u32> = None;

    if !clean_q.is_empty() {
        let search_url = format!("https://miruro.cx/search?q={}", url_encode(clean_q));
        if let Ok(resp) = http.get(&search_url).timeout(Duration::from_secs(7)).send().await {
            if resp.status().is_success() {
                if let Ok(html) = resp.text().await {
                    if let Some(pos) = html.find("items:[") {
                        let slice = &html[pos + "items:[".len()..];
                        let end = slice.find(",entityItems:").unwrap_or(slice.len().min(32000));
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
    let Ok(resp) = http.get(&watch_url).timeout(Duration::from_secs(8)).send().await else {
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
            let streams_end = streams_slice.find(']').unwrap_or(streams_slice.len().min(4096));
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
                        file_name: format!("miruro_{tmdb_id}_ep{ep}.{}", if is_hls { "m3u8" } else { "mp4" }),
                        playback_url,
                        subtitles_url: None,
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
            Some(id) if !id.trim().is_empty() => resolve_cotonet(http, store, id.trim(), season_ep).await,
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

pub async fn fetch_aniskip(http: &Client, mal_id: i64, episode: i32, length: f64) -> SkipTimesResponse {
    let url = format!(
        "https://api.aniskip.com/v2/skip-times/{mal_id}/{episode}?types=op&types=ed&episodeLength={length:.0}"
    );
    let Ok(resp) = http.get(&url).timeout(Duration::from_secs(5)).send().await else {
        return SkipTimesResponse { found: false, op: None, ed: None };
    };
    if !resp.status().is_success() {
        return SkipTimesResponse { found: false, op: None, ed: None };
    }
    let Ok(parsed) = resp.json::<AniSkipApiResp>().await else {
        return SkipTimesResponse { found: false, op: None, ed: None };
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
    SkipTimesResponse {
        found: parsed.found && (op.is_some() || ed.is_some()),
        op,
        ed,
    }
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
    Some(format!("{}{}{}", &line[..start + marker.len()], proxied, &after[end..]))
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
