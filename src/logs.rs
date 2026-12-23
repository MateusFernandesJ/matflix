use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use serde::Serialize;

use crate::selection::now_secs;

/// In-memory ring buffer for recent operational events.
///
/// Only structured, non-secret fields are stored. Details pass through
/// [`sanitize_detail`] before they enter the buffer, so URLs with query strings,
/// bearer tokens and long hex tokens are never exposed by the admin endpoint.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct LogEntry {
    pub ts: u64,
    pub level: String,
    pub event: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tmdb_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub season: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub episode: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u128>,
}

#[derive(Clone, Debug, Default)]
pub struct LogContext {
    pub user_hash: Option<String>,
    pub content_type: Option<String>,
    pub title: Option<String>,
    pub tmdb_id: Option<i64>,
    pub season: Option<i32>,
    pub episode: Option<i32>,
    pub query: Option<String>,
    pub result_count: Option<usize>,
    pub duration_ms: Option<u128>,
}

#[derive(Clone)]
pub struct LogStore {
    inner: Arc<Mutex<VecDeque<LogEntry>>>,
    capacity: usize,
}

impl Default for LogStore {
    fn default() -> Self {
        Self::new(500)
    }
}

impl LogStore {
    pub fn new(capacity: usize) -> Self {
        let capacity = capacity.clamp(1, 5000);
        Self {
            inner: Arc::new(Mutex::new(VecDeque::with_capacity(capacity))),
            capacity,
        }
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn push(&self, level: &str, event: &str, provider: Option<&str>, detail: Option<&str>) {
        self.push_context(level, event, provider, detail, LogContext::default());
    }

    pub fn push_context(
        &self,
        level: &str,
        event: &str,
        provider: Option<&str>,
        detail: Option<&str>,
        context: LogContext,
    ) {
        let entry = LogEntry {
            ts: now_secs(),
            level: level.to_string(),
            event: event.to_string(),
            provider: provider.map(|p| sanitize_detail(p)),
            detail: detail.map(sanitize_detail),
            user_hash: context.user_hash.map(|v| sanitize_detail(&v)),
            content_type: context.content_type.map(|v| sanitize_detail(&v)),
            title: context.title.map(|v| sanitize_detail(&v)),
            tmdb_id: context.tmdb_id,
            season: context.season,
            episode: context.episode,
            query: context.query.map(|v| sanitize_detail(&v)),
            result_count: context.result_count,
            duration_ms: context.duration_ms,
        };
        let mut guard = self.inner.lock().unwrap();
        if guard.len() >= self.capacity {
            guard.pop_front();
        }
        guard.push_back(entry);
    }

    pub fn info(&self, event: &str, provider: Option<&str>, detail: Option<&str>) {
        self.push("info", event, provider, detail);
    }

    pub fn warn(&self, event: &str, provider: Option<&str>, detail: Option<&str>) {
        self.push("warn", event, provider, detail);
    }

    pub fn error(&self, event: &str, provider: Option<&str>, detail: Option<&str>) {
        self.push("error", event, provider, detail);
    }

    /// Return the newest `limit` entries in chronological order (oldest first).
    pub fn recent(&self, limit: usize) -> Vec<LogEntry> {
        let guard = self.inner.lock().unwrap();
        let take = limit.min(guard.len());
        guard.iter().skip(guard.len() - take).cloned().collect()
    }

    pub fn len(&self) -> usize {
        self.inner.lock().unwrap().len()
    }
}

/// Remove secrets and noisy data from a log detail string.
///
/// Rules:
/// - control characters become spaces;
/// - `Bearer <value>` and `Basic <value>` credentials are redacted;
/// - URL query strings and fragments are removed (`https://host/path?token=...`);
/// - long opaque tokens (32+ chars of hex/base64-ish data) are redacted;
/// - the result is capped to 300 characters.
pub fn sanitize_detail(input: &str) -> String {
    let cleaned: String = input
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let mut out = String::with_capacity(cleaned.len().min(300));
    let mut rest = cleaned.as_str();
    while !rest.is_empty() {
        let lower = rest.to_ascii_lowercase();
        let auth_prefix = if lower.starts_with("bearer ") {
            Some("Bearer [redacted]")
        } else if lower.starts_with("basic ") {
            Some("Basic [redacted]")
        } else {
            None
        };
        if let Some(marker) = auth_prefix {
            out.push_str(marker);
            rest = rest
                .split_once(char::is_whitespace)
                .and_then(|(_, tail)| tail.split_once(char::is_whitespace).map(|(_, t)| t))
                .unwrap_or("");
            continue;
        }
        if lower.starts_with("http://") || lower.starts_with("https://") {
            let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
            let url = &rest[..end];
            let clean_url = url.split(['?', '#']).next().unwrap_or(url);
            out.push_str(clean_url);
            rest = &rest[end..];
            continue;
        }
        let ch = rest.chars().next().unwrap();
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            let end = rest
                .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
                .unwrap_or(rest.len());
            let token = &rest[..end];
            if looks_like_secret(token) {
                out.push_str("[redacted]");
            } else {
                out.push_str(token);
            }
            rest = &rest[end..];
            continue;
        }
        out.push(ch);
        rest = &rest[ch.len_utf8()..];
    }
    out.chars().take(300).collect()
}

fn looks_like_secret(token: &str) -> bool {
    if token.len() < 32 {
        return false;
    }
    let hex =
        token.len() >= 32 && token.len() % 2 == 0 && token.bytes().all(|b| b.is_ascii_hexdigit());
    let opaque = token.len() >= 40
        && token.bytes().any(|b| b.is_ascii_digit())
        && token.bytes().any(|b| b.is_ascii_uppercase())
        && token.bytes().any(|b| b.is_ascii_lowercase());
    hex || opaque
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ring_buffer_caps_and_keeps_order() {
        let store = LogStore::new(3);
        store.info("a", None, None);
        store.warn("b", Some("hianime"), Some("timeout"));
        store.error("c", Some("allanime"), Some("http 403"));
        store.info("d", None, None);
        let entries = store.recent(10);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].event, "b");
        assert_eq!(entries[2].event, "d");
        assert_eq!(store.recent(2)[0].event, "c");
    }

    #[test]
    fn sanitize_removes_url_queries_and_credentials() {
        let raw = "GET https://cdn.example/master.m3u8?token=supersecret&sig=abc failed Bearer sk_live_secret";
        let clean = sanitize_detail(raw);
        assert!(!clean.contains("supersecret"));
        assert!(!clean.contains("sig=abc"));
        assert!(!clean.contains("sk_live_secret"));
        assert!(clean.contains("https://cdn.example/master.m3u8"));
        assert!(clean.contains("Bearer [redacted]"));
    }

    #[test]
    fn sanitize_redacts_long_hex_and_controls() {
        let secret = "a".repeat(64);
        let clean = sanitize_detail(&format!("token\n{secret} ok"));
        assert!(!clean.contains(&secret));
        assert!(clean.contains("[redacted]"));
        assert!(!clean.contains('\n'));
    }

    #[test]
    fn admin_payload_has_no_secrets() {
        let store = LogStore::new(10);
        store.warn(
            "anime_provider_failed",
            Some("hianime"),
            Some("GET https://hianime.fm/api?token=abc123 status=403 Bearer hidden"),
        );
        let json = serde_json::to_string(&store.recent(10)).unwrap();
        assert!(!json.contains("abc123"));
        assert!(!json.contains("hidden"));
        assert!(json.contains("https://hianime.fm/api "));
    }
}
