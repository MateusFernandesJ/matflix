use std::collections::BTreeMap;

use serde_json::Value;

use crate::db::{CatalogStats, Db};
use crate::error::AppError;
use crate::telegram::{InlineItem, InlineKind, Telegram};

/// Bot query keys observed in the reference app (FenixRepository.kt).
pub const CATALOG_V2: &str = "catalog_v2=";
pub const CATALOG_LEGACY: &str = "catalog=";

/// Fetch catalog metadata from the bot inline query and store it in SQLite.
/// The catalog is a small metadata JSON (TMDB ids + age ratings), not a movie file.
pub async fn sync_catalog(
    tg: &Telegram,
    db: &Db,
    max_bytes: u64,
) -> Result<CatalogStats, AppError> {
    let items = match tg.inline_query_retry(CATALOG_V2, "", 2).await {
        Ok(items) if !items.is_empty() => items,
        _ => tg.inline_query_retry(CATALOG_LEGACY, "", 2).await?,
    };
    let item: &InlineItem = items
        .iter()
        .find(|i| matches!(i.kind, InlineKind::File(_)))
        .ok_or_else(|| AppError::Upstream("catalog query returned no document".into()))?;
    let InlineKind::File(file) = &item.kind else {
        unreachable!()
    };
    let version = if item.description.is_empty() {
        "unknown"
    } else {
        item.description.as_str()
    };

    let stats = db.catalog_stats()?;
    let saved_version = db.get_meta("catalog_version")?;
    if stats.movies > 0 && saved_version.as_deref() == Some(version) {
        return Ok(stats);
    }

    let bytes = tg.download_full(file, max_bytes).await?;
    let json: Value = serde_json::from_slice(&bytes)
        .map_err(|e| AppError::Upstream(format!("catalog JSON parse error: {e}")))?;
    let updated_at = json.get("updated_at").and_then(|v| v.as_str());
    let movies = parse_section(json.get("movies"));
    let series = parse_section(json.get("series"));
    if movies.is_empty() && series.is_empty() {
        return Err(AppError::Upstream("catalog contained no items".into()));
    }
    db.replace_catalog(&movies, &series, updated_at)?;
    db.set_meta("catalog_version", version)?;
    db.catalog_stats()
}

/// Accepts both catalog shapes seen in FenixRepository.parseCatalogJson:
/// `[1,2]` or `{"10":[1,2],"12":[3],"NR":[4]}`.
fn parse_section(v: Option<&Value>) -> BTreeMap<String, Vec<i64>> {
    let mut out: BTreeMap<String, Vec<i64>> = BTreeMap::new();
    let Some(v) = v else {
        return out;
    };
    if let Some(arr) = v.as_array() {
        let ids: Vec<i64> = arr.iter().filter_map(|x| x.as_i64()).collect();
        if !ids.is_empty() {
            // Array shape carries no age rating. Use empty rating label.
            out.insert(String::new(), ids);
        }
    } else if let Some(obj) = v.as_object() {
        for (rating, ids_val) in obj {
            if let Some(arr) = ids_val.as_array() {
                let ids: Vec<i64> = arr.iter().filter_map(|x| x.as_i64()).collect();
                if !ids.is_empty() {
                    out.entry(rating.clone()).or_default().extend(ids);
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_rating_map() {
        let v = json!({"10": [1, 2], "NR": [3]});
        let m = parse_section(Some(&v));
        assert_eq!(m.get("10").unwrap(), &vec![1, 2]);
        assert_eq!(m.get("NR").unwrap(), &vec![3]);
    }

    #[test]
    fn parses_plain_array() {
        let v = json!([5, 6, "x"]);
        let m = parse_section(Some(&v));
        assert_eq!(m.get("").unwrap(), &vec![5, 6]);
    }
}
