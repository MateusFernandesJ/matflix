use std::collections::HashMap;
use std::sync::LazyLock;

use axum::extract::{FromRequestParts, Path};
use axum::http::request::Parts;
use sqids::Sqids;

use crate::content::ContentKind;
use crate::error::AppError;

/// Shared deterministic 62-char alphanumeric alphabet (no `-` so `{slug}-{sqid}` splits cleanly).
pub const SQIDS_ALPHABET: &str = "Pmx1b5sBwpRdiaguXC2heJZjonNqAVSyHv0TrF4Wl9QKYDM6zOkEG8IULt7f3c";
pub const SQIDS_MIN_LENGTH: u8 = 6;

static SQIDS_CODEC: LazyLock<Sqids> = LazyLock::new(|| {
    Sqids::builder()
        .alphabet(SQIDS_ALPHABET.chars().collect())
        .min_length(SQIDS_MIN_LENGTH)
        .build()
        .expect("valid fixed Sqids configuration")
});

/// Encodes `(ContentKind, numeric_id)` into a canonical, collision-free Sqid string.
pub fn encode_content_id(kind: ContentKind, id: i64) -> Result<String, AppError> {
    if id <= 0 {
        return Err(AppError::BadRequest("content id must be positive".into()));
    }
    SQIDS_CODEC
        .encode(&[kind.code(), id as u64])
        .map_err(|e| AppError::Internal(format!("sqids encode failed: {e}")))
}

/// Decodes a Sqid string back into `(ContentKind, numeric_id)` with canonical round-trip validation.
pub fn decode_content_id(raw: &str) -> Result<(ContentKind, i64), AppError> {
    if raw.is_empty() || raw.len() > 64 || !raw.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(AppError::BadRequest("invalid content id format".into()));
    }
    let nums = SQIDS_CODEC.decode(raw);
    if nums.len() != 2 {
        return Err(AppError::BadRequest("invalid content id".into()));
    }
    let kind_code = nums[0];
    let item_id = nums[1];
    if item_id == 0 || item_id > i64::MAX as u64 {
        return Err(AppError::BadRequest("invalid content id range".into()));
    }
    let kind = ContentKind::from_code(kind_code)
        .ok_or_else(|| AppError::BadRequest("unknown content kind code".into()))?;

    // Reject non-canonical encodings (must round-trip identically).
    let canonical = SQIDS_CODEC
        .encode(&[kind_code, item_id])
        .map_err(|_| AppError::BadRequest("invalid content id".into()))?;
    if canonical != raw {
        return Err(AppError::BadRequest("non-canonical content id".into()));
    }

    Ok((kind, item_id as i64))
}

/// Splits an optional SEO slug prefix (`{slug}-{sqid}`) from the trailing ID token.
pub fn split_slug_and_id(segment: &str) -> Result<(Option<&str>, &str), AppError> {
    let trimmed = segment.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.contains('/') || trimmed.contains("..") {
        return Err(AppError::BadRequest("invalid content identifier".into()));
    }
    if trimmed.starts_with('-') {
        return Err(AppError::BadRequest("invalid content identifier".into()));
    }
    if let Some((slug, id_part)) = trimmed.rsplit_once('-') {
        if slug.is_empty() || id_part.is_empty() {
            return Err(AppError::BadRequest("invalid content slug or id".into()));
        }
        if !slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err(AppError::BadRequest("invalid content slug".into()));
        }
        return Ok((Some(slug), id_part));
    }
    Ok((None, trimmed))
}

/// Resolved identifier extracted from a route segment.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DecodedId {
    pub kind: Option<ContentKind>,
    pub raw_id: i64,
    pub sqid: Option<String>,
    pub slug: Option<String>,
    pub is_legacy_numeric: bool,
}

/// Parses either `{sqid}`, `{slug}-{sqid}`, or a legacy positive numeric ID `{tmdb_id}`.
pub fn parse_id_segment(segment: &str) -> Result<DecodedId, AppError> {
    let (slug, id_part) = split_slug_and_id(segment)?;
    if slug.is_none() && id_part.bytes().all(|b| b.is_ascii_digit()) {
        let numeric = id_part
            .parse::<i64>()
            .map_err(|_| AppError::BadRequest("invalid numeric id".into()))?;
        if numeric <= 0 {
            return Err(AppError::BadRequest("id must be positive".into()));
        }
        return Ok(DecodedId {
            kind: None,
            raw_id: numeric,
            sqid: None,
            slug: None,
            is_legacy_numeric: true,
        });
    }
    let (kind, raw_id) = decode_content_id(id_part)?;
    Ok(DecodedId {
        kind: Some(kind),
        raw_id,
        sqid: Some(id_part.to_string()),
        slug: slug.map(str::to_string),
        is_legacy_numeric: false,
    })
}

/// Resolves both `{kind}` segment and `{id}` segment consistently for generic `/content/{kind}/{id}` routes.
pub fn resolve_content_target(
    kind_segment: &str,
    id_segment: &str,
    has_episode_params: bool,
) -> Result<(ContentKind, i64, Option<String>), AppError> {
    let candidates = ContentKind::candidates_for_segment(kind_segment);
    if candidates.is_empty() {
        return Err(AppError::NotFound);
    }
    let parsed = parse_id_segment(id_segment)?;
    let kind = match parsed.kind {
        Some(decoded_kind) => {
            if !decoded_kind.matches_segment(kind_segment) {
                return Err(AppError::NotFound);
            }
            decoded_kind
        }
        None => ContentKind::resolve_segment(kind_segment, has_episode_params)
            .ok_or(AppError::NotFound)?,
    };
    let sqid = parsed.sqid.or_else(|| encode_content_id(kind, parsed.raw_id).ok());
    Ok((kind, parsed.raw_id, sqid))
}

/// Axum extractor for single-ID legacy routes (accepts either a Sqid, `{slug}-{sqid}`, or positive integer).
#[derive(Clone, Debug)]
pub struct ContentIdParam(pub DecodedId);

impl ContentIdParam {
    pub fn resolve_for_kind(&self, expected: ContentKind) -> Result<i64, AppError> {
        if let Some(decoded_kind) = self.0.kind {
            if decoded_kind != expected {
                return Err(AppError::NotFound);
            }
        }
        Ok(self.0.raw_id)
    }
}

impl<S> FromRequestParts<S> for ContentIdParam
where
    S: Send + Sync,
{
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let Path(params) = Path::<HashMap<String, String>>::from_request_parts(parts, state)
            .await
            .map_err(|_| AppError::BadRequest("invalid route parameters".into()))?;
        let raw = params
            .get("id")
            .or_else(|| params.get("tmdb_id"))
            .or_else(|| params.get("series_id"))
            .ok_or_else(|| AppError::BadRequest("missing content id".into()))?;
        Ok(Self(parse_id_segment(raw)?))
    }
}

/// Axum extractor for generic `/content/{kind}/{id}` routes.
#[derive(Clone, Debug)]
pub struct ContentRoutePath {
    pub kind_segment: String,
    pub parsed_id: DecodedId,
}

impl ContentRoutePath {
    pub fn resolve(&self, has_episode_params: bool) -> Result<(ContentKind, i64, String), AppError> {
        let candidates = ContentKind::candidates_for_segment(&self.kind_segment);
        if candidates.is_empty() {
            return Err(AppError::NotFound);
        }
        let kind = match self.parsed_id.kind {
            Some(decoded_kind) => {
                if !decoded_kind.matches_segment(&self.kind_segment) {
                    return Err(AppError::NotFound);
                }
                decoded_kind
            }
            None => ContentKind::resolve_segment(&self.kind_segment, has_episode_params)
                .ok_or(AppError::NotFound)?,
        };
        let sqid = match &self.parsed_id.sqid {
            Some(s) => s.clone(),
            None => encode_content_id(kind, self.parsed_id.raw_id)?,
        };
        Ok((kind, self.parsed_id.raw_id, sqid))
    }
}

impl<S> FromRequestParts<S> for ContentRoutePath
where
    S: Send + Sync,
{
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let Path(params) = Path::<HashMap<String, String>>::from_request_parts(parts, state)
            .await
            .map_err(|_| AppError::BadRequest("invalid route parameters".into()))?;
        let kind_segment = params
            .get("kind")
            .ok_or(AppError::NotFound)?
            .to_string();
        let raw_id = params
            .get("id")
            .ok_or_else(|| AppError::BadRequest("missing content id".into()))?;
        Ok(Self {
            kind_segment,
            parsed_id: parse_id_segment(raw_id)?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn sqids_alphabet_is_valid_62_unique_chars() {
        assert_eq!(SQIDS_ALPHABET.len(), 62);
        let set: HashSet<char> = SQIDS_ALPHABET.chars().collect();
        assert_eq!(set.len(), 62);
        assert!(!SQIDS_ALPHABET.contains('-'));
    }

    #[test]
    fn sqids_round_trips_without_cross_type_collisions() {
        let movie = encode_content_id(ContentKind::Movie, 550).unwrap();
        let series = encode_content_id(ContentKind::Series, 550).unwrap();
        let anime_mv = encode_content_id(ContentKind::AnimeMovie, 550).unwrap();
        let anime_tv = encode_content_id(ContentKind::AnimeSeries, 550).unwrap();
        let course = encode_content_id(ContentKind::Course, 550).unwrap();

        let all = [&movie, &series, &anime_mv, &anime_tv, &course];
        for s in all {
            assert!(s.len() >= SQIDS_MIN_LENGTH as usize);
        }
        let uniq: HashSet<&str> = all.iter().map(|s| s.as_str()).collect();
        assert_eq!(uniq.len(), 5);

        assert_eq!(decode_content_id(&movie).unwrap(), (ContentKind::Movie, 550));
        assert_eq!(decode_content_id(&series).unwrap(), (ContentKind::Series, 550));
        assert_eq!(
            decode_content_id(&anime_mv).unwrap(),
            (ContentKind::AnimeMovie, 550)
        );
        assert_eq!(
            decode_content_id(&anime_tv).unwrap(),
            (ContentKind::AnimeSeries, 550)
        );
        assert_eq!(
            decode_content_id(&course).unwrap(),
            (ContentKind::Course, 550)
        );
        eprintln!(
            "GOLDEN_SQIDS movie_550={} series_550={} anime_mv_550={} anime_tv_550={} course_550={} movie_286217={} series_1396={} anime_tv_37854={}",
            movie,
            series,
            anime_mv,
            anime_tv,
            course,
            encode_content_id(ContentKind::Movie, 286217).unwrap(),
            encode_content_id(ContentKind::Series, 1396).unwrap(),
            encode_content_id(ContentKind::AnimeSeries, 37854).unwrap(),
        );
    }

    #[test]
    fn invalid_ids_and_mismatched_types_fail_cleanly() {
        assert!(parse_id_segment("").is_err());
        assert!(parse_id_segment("0").is_err());
        assert!(parse_id_segment("-42").is_err());
        assert!(parse_id_segment("invalid!!").is_err());
        assert!(parse_id_segment("slug-with-bad-id!").is_err());

        // Single-number sqid must be rejected because we require [kind, id]
        let single = SQIDS_CODEC.encode(&[550]).unwrap();
        assert!(decode_content_id(&single).is_err());

        // Mismatch between URL segment and Sqid kind returns NotFound
        let series_sqid = encode_content_id(ContentKind::Series, 1396).unwrap();
        let err = resolve_content_target("filmes", &series_sqid, false).unwrap_err();
        assert!(matches!(err, AppError::NotFound));
    }

    #[test]
    fn slug_plus_sqid_and_legacy_numeric_ids_resolve() {
        let sqid = encode_content_id(ContentKind::Movie, 286217).unwrap();
        let with_slug = format!("perdido-em-marte-{sqid}");
        let (kind, id, resolved_sqid) =
            resolve_content_target("filmes", &with_slug, false).unwrap();
        assert_eq!(kind, ContentKind::Movie);
        assert_eq!(id, 286217);
        assert_eq!(resolved_sqid.as_deref(), Some(sqid.as_str()));

        let (leg_kind, leg_id, leg_sqid) =
            resolve_content_target("series", "1396", true).unwrap();
        assert_eq!(leg_kind, ContentKind::Series);
        assert_eq!(leg_id, 1396);
        assert_eq!(
            leg_sqid.unwrap(),
            encode_content_id(ContentKind::Series, 1396).unwrap()
        );
    }

    #[test]
    fn benchmark_sqids_vs_snowflake_base62() {
        use std::time::Instant;

        const BASE62: &[u8; 62] =
            b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
        fn encode_base62(mut n: u64) -> String {
            if n == 0 {
                return "0".into();
            }
            let mut buf = Vec::with_capacity(11);
            while n > 0 {
                buf.push(BASE62[(n % 62) as usize]);
                n /= 62;
            }
            buf.reverse();
            String::from_utf8(buf).unwrap()
        }
        fn decode_base62(s: &str) -> Option<u64> {
            let mut acc = 0u64;
            for b in s.bytes() {
                let v = match b {
                    b'0'..=b'9' => b - b'0',
                    b'A'..=b'Z' => b - b'A' + 10,
                    b'a'..=b'z' => b - b'a' + 36,
                    _ => return None,
                };
                acc = acc.checked_mul(62)?.checked_add(v as u64)?;
            }
            Some(acc)
        }

        // Warmup Sqids LazyLock
        let _ = encode_content_id(ContentKind::Movie, 550).unwrap();

        let n = 10_000u64;
        let t0 = Instant::now();
        let mut sqid_bytes = 0usize;
        for i in 1..=n {
            let s = encode_content_id(ContentKind::Movie, i as i64).unwrap();
            sqid_bytes += s.len();
            let (k, id) = decode_content_id(&s).unwrap();
            assert_eq!((k, id), (ContentKind::Movie, i as i64));
        }
        let sqid_elapsed = t0.elapsed();

        // Simulate Snowflake 64-bit ID + Base62 + HashMap lookup (50k catalog)
        let mut map = HashMap::with_capacity(50_000);
        for i in 1..=50_000u64 {
            let sf = (1_700_000_000_000u64 << 22) | (1 << 12) | (i & 0xfff);
            map.insert(sf, (1u8, i));
        }
        let t1 = Instant::now();
        let mut sf_bytes = 0usize;
        for i in 1..=n {
            let sf = (1_700_000_000_000u64 << 22) | (1 << 12) | (i & 0xfff);
            let b62 = encode_base62(sf);
            sf_bytes += b62.len();
            let dec = decode_base62(&b62).unwrap();
            let _ = map.get(&dec);
        }
        let sf_elapsed = t1.elapsed();

        eprintln!(
            "BENCHMARK ({n} round-trips): Sqids={:?} (avg_len={:.2}) | Snowflake+Base62+Map={:?} (avg_len={:.2})",
            sqid_elapsed,
            sqid_bytes as f64 / n as f64,
            sf_elapsed,
            sf_bytes as f64 / n as f64
        );
    }
}
