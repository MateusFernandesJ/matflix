use rusqlite::{params, Connection, OptionalExtension};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

use crate::error::AppError;

pub struct Db {
    conn: Mutex<Connection>,
}

#[derive(Debug, Clone)]
pub struct Selection {
    pub token: String,
    pub created_at: i64,
    /// Logical bot query without timestamp, e.g. `streams_mv=123`.
    pub query: String,
    pub file_json: String,
    pub result_json: String,
}

#[derive(Debug, Default, Clone)]
pub struct CatalogStats {
    pub updated_at: Option<String>,
    pub movies: i64,
    pub series: i64,
}

/// Represents an item in the user's "Minha Lista" (My List)
#[derive(Debug, Clone)]
pub struct MyListItem {
    pub id: i64,
    pub media_type: String, // "movie" or "series"
    pub tmdb_id: i64,
    pub title: String,
    pub poster_url: Option<String>,
    pub added_at: i64,
}

#[derive(Debug, Clone)]
pub struct R2StreamRecord {
    pub cache_token: String,
    pub stream_token: String,
    pub cache_key: String,
    pub user_hash: String,
    pub media_kind: String,
    pub media_id: i64,
    pub season: i32,
    pub episode: i32,
    pub stream_id: String,
    pub source_kind: String,
    pub source_ref: String,
    pub mime_type: String,
    pub total_size: u64,
    pub created_at: i64,
    pub last_accessed: i64,
    pub expires_at: i64,
}

#[derive(Debug, Clone)]
pub struct R2SegmentRecord {
    pub object_key: String,
    pub cache_key: String,
    pub segment_index: u64,
    pub byte_start: u64,
    pub byte_end: u64,
    pub size_bytes: u64,
    pub created_at: i64,
    pub last_accessed: i64,
    pub expires_at: i64,
}

impl Db {
    pub fn open(path: &Path) -> Result<Self, AppError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "busy_timeout", 5000)?;
        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS catalog_items (
                media_type TEXT NOT NULL,
                tmdb_id INTEGER NOT NULL,
                rating TEXT NOT NULL,
                PRIMARY KEY (media_type, tmdb_id)
            );
            CREATE TABLE IF NOT EXISTS selections (
                token TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL,
                query TEXT NOT NULL,
                file_json TEXT NOT NULL,
                result_json TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_selections_created ON selections(created_at);
            CREATE TABLE IF NOT EXISTS my_list (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                media_type TEXT NOT NULL,
                tmdb_id INTEGER NOT NULL,
                title TEXT NOT NULL,
                poster_url TEXT,
                added_at INTEGER NOT NULL,
                UNIQUE(media_type, tmdb_id)
            );
            CREATE INDEX IF NOT EXISTS idx_my_list_media_type ON my_list(media_type);
            CREATE INDEX IF NOT EXISTS idx_my_list_added_at ON my_list(added_at);
            CREATE TABLE IF NOT EXISTS r2_streams (
                cache_token TEXT PRIMARY KEY,
                stream_token TEXT NOT NULL DEFAULT '',
                cache_key TEXT NOT NULL,
                user_hash TEXT NOT NULL,
                media_kind TEXT NOT NULL,
                media_id INTEGER NOT NULL,
                season INTEGER NOT NULL,
                episode INTEGER NOT NULL,
                stream_id TEXT NOT NULL,
                source_kind TEXT NOT NULL,
                source_ref TEXT NOT NULL,
                mime_type TEXT NOT NULL,
                total_size INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                last_accessed INTEGER NOT NULL,
                expires_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_r2_streams_stream_token ON r2_streams(stream_token);
            CREATE INDEX IF NOT EXISTS idx_r2_streams_key ON r2_streams(cache_key);
            CREATE INDEX IF NOT EXISTS idx_r2_streams_expires ON r2_streams(expires_at);
            CREATE TABLE IF NOT EXISTS r2_segments (
                object_key TEXT PRIMARY KEY,
                cache_key TEXT NOT NULL,
                segment_index INTEGER NOT NULL,
                byte_start INTEGER NOT NULL,
                byte_end INTEGER NOT NULL,
                size_bytes INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                last_accessed INTEGER NOT NULL,
                expires_at INTEGER NOT NULL,
                UNIQUE(cache_key, segment_index)
            );
            CREATE INDEX IF NOT EXISTS idx_r2_segments_lru ON r2_segments(last_accessed ASC, created_at ASC);
            CREATE INDEX IF NOT EXISTS idx_r2_segments_expires ON r2_segments(expires_at);
            ",
        )?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<(), AppError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO meta(key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn get_meta(&self, key: &str) -> Result<Option<String>, AppError> {
        let conn = self.conn.lock().unwrap();
        let v = conn
            .query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| {
                r.get::<_, String>(0)
            })
            .optional()?;
        Ok(v)
    }

    /// Replace the catalog atomically. Input maps rating label -> TMDB ids.
    pub fn replace_catalog(
        &self,
        movies: &BTreeMap<String, Vec<i64>>,
        series: &BTreeMap<String, Vec<i64>>,
        updated_at: Option<&str>,
    ) -> Result<(), AppError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM catalog_items", [])?;
        {
            let mut stmt = tx.prepare(
                "INSERT OR REPLACE INTO catalog_items(media_type, tmdb_id, rating) VALUES (?1, ?2, ?3)",
            )?;
            for (rating, ids) in movies {
                for id in ids {
                    stmt.execute(params!["movie", id, rating])?;
                }
            }
            for (rating, ids) in series {
                for id in ids {
                    stmt.execute(params!["series", id, rating])?;
                }
            }
        }
        if let Some(ts) = updated_at {
            tx.execute(
                "INSERT INTO meta(key, value) VALUES ('catalog_updated_at', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![ts],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn catalog_stats(&self) -> Result<CatalogStats, AppError> {
        let conn = self.conn.lock().unwrap();
        let movies: i64 = conn.query_row(
            "SELECT COUNT(*) FROM catalog_items WHERE media_type = 'movie'",
            [],
            |r| r.get(0),
        )?;
        let series: i64 = conn.query_row(
            "SELECT COUNT(*) FROM catalog_items WHERE media_type = 'series'",
            [],
            |r| r.get(0),
        )?;
        let updated_at = conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'catalog_updated_at'",
                [],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        Ok(CatalogStats {
            updated_at,
            movies,
            series,
        })
    }

    pub fn catalog_lookup(
        &self,
        media_type: &str,
        tmdb_id: i64,
    ) -> Result<Option<String>, AppError> {
        let conn = self.conn.lock().unwrap();
        let v = conn
            .query_row(
                "SELECT rating FROM catalog_items WHERE media_type = ?1 AND tmdb_id = ?2",
                params![media_type, tmdb_id],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        Ok(v)
    }

    pub fn insert_selection(&self, sel: &Selection) -> Result<(), AppError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO selections(token, created_at, query, file_json, result_json)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                sel.token,
                sel.created_at,
                sel.query,
                sel.file_json,
                sel.result_json
            ],
        )?;
        Ok(())
    }

    pub fn get_selection(&self, token: &str) -> Result<Option<Selection>, AppError> {
        let conn = self.conn.lock().unwrap();
        let v = conn
            .query_row(
                "SELECT token, created_at, query, file_json, result_json FROM selections WHERE token = ?1",
                params![token],
                |r| {
                    Ok(Selection {
                        token: r.get(0)?,
                        created_at: r.get(1)?,
                        query: r.get(2)?,
                        file_json: r.get(3)?,
                        result_json: r.get(4)?,
                    })
                },
            )
            .optional()?;
        Ok(v)
    }

    pub fn delete_expired_selections(&self, before_ts: i64) -> Result<usize, AppError> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "DELETE FROM selections WHERE created_at < ?1",
            params![before_ts],
        )?;
        Ok(n)
    }

    pub fn insert_r2_stream(&self, rec: &R2StreamRecord) -> Result<(), AppError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO r2_streams(
                cache_token, stream_token, cache_key, user_hash, media_kind, media_id,
                season, episode, stream_id, source_kind, source_ref, mime_type,
                total_size, created_at, last_accessed, expires_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            params![
                rec.cache_token,
                rec.stream_token,
                rec.cache_key,
                rec.user_hash,
                rec.media_kind,
                rec.media_id,
                rec.season,
                rec.episode,
                rec.stream_id,
                rec.source_kind,
                rec.source_ref,
                rec.mime_type,
                rec.total_size as i64,
                rec.created_at,
                rec.last_accessed,
                rec.expires_at,
            ],
        )?;
        Ok(())
    }

    pub fn get_r2_stream_by_cache_token(
        &self,
        cache_token: &str,
        now: i64,
    ) -> Result<Option<R2StreamRecord>, AppError> {
        let conn = self.conn.lock().unwrap();
        let v = conn
            .query_row(
                "SELECT cache_token, stream_token, cache_key, user_hash, media_kind, media_id,
                        season, episode, stream_id, source_kind, source_ref, mime_type,
                        total_size, created_at, last_accessed, expires_at
                 FROM r2_streams
                 WHERE cache_token = ?1 AND expires_at > ?2",
                params![cache_token, now],
                row_to_r2_stream,
            )
            .optional()?;
        Ok(v)
    }

    pub fn get_r2_stream_by_stream_token(
        &self,
        stream_token: &str,
        now: i64,
    ) -> Result<Option<R2StreamRecord>, AppError> {
        let conn = self.conn.lock().unwrap();
        let v = conn
            .query_row(
                "SELECT cache_token, stream_token, cache_key, user_hash, media_kind, media_id,
                        season, episode, stream_id, source_kind, source_ref, mime_type,
                        total_size, created_at, last_accessed, expires_at
                 FROM r2_streams
                 WHERE stream_token = ?1 AND expires_at > ?2
                 ORDER BY created_at DESC LIMIT 1",
                params![stream_token, now],
                row_to_r2_stream,
            )
            .optional()?;
        Ok(v)
    }

    pub fn touch_r2_stream(
        &self,
        cache_token: &str,
        now: i64,
        expires_at: i64,
    ) -> Result<(), AppError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE r2_streams SET last_accessed = ?2, expires_at = MAX(expires_at, ?3) WHERE cache_token = ?1",
            params![cache_token, now, expires_at],
        )?;
        Ok(())
    }

    pub fn update_r2_stream_meta(
        &self,
        cache_key: &str,
        total_size: u64,
        mime_type: &str,
    ) -> Result<(), AppError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE r2_streams
             SET total_size = CASE WHEN ?2 > 0 THEN ?2 ELSE total_size END,
                 mime_type = CASE WHEN ?3 != '' THEN ?3 ELSE mime_type END
             WHERE cache_key = ?1",
            params![cache_key, total_size as i64, mime_type],
        )?;
        Ok(())
    }

    pub fn delete_expired_r2_streams(&self, now: i64) -> Result<usize, AppError> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "DELETE FROM r2_streams WHERE expires_at <= ?1",
            params![now],
        )?;
        Ok(n)
    }

    /// Removes every cached stream record (and its segments) for the same user,
    /// media kind, media id, season and episode. This keeps a single active
    /// cache record per user+title and prevents stale tokens from being served.
    pub fn delete_r2_streams_for_user_media(
        &self,
        user_hash: &str,
        media_kind: &str,
        media_id: i64,
        season: i32,
        episode: i32,
    ) -> Result<usize, AppError> {
        let conn = self.conn.lock().unwrap();
        // Collect cache_keys first so their segments can be removed too.
        let mut stmt = conn.prepare(
            "SELECT cache_key FROM r2_streams \
             WHERE user_hash = ?1 AND media_kind = ?2 AND media_id = ?3 \
               AND season = ?4 AND episode = ?5",
        )?;
        let keys: Vec<String> = stmt
            .query_map(params![user_hash, media_kind, media_id, season, episode], |r| {
                r.get(0)
            })?
            .collect::<Result<Vec<_>, _>>()?;
        for key in &keys {
            conn.execute("DELETE FROM r2_segments WHERE cache_key = ?1", params![key])?;
        }
        let n = conn.execute(
            "DELETE FROM r2_streams \
             WHERE user_hash = ?1 AND media_kind = ?2 AND media_id = ?3 \
               AND season = ?4 AND episode = ?5",
            params![user_hash, media_kind, media_id, season, episode],
        )?;
        Ok(n)
    }

    pub fn upsert_r2_segment(&self, seg: &R2SegmentRecord) -> Result<(), AppError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO r2_segments(
                object_key, cache_key, segment_index, byte_start, byte_end,
                size_bytes, created_at, last_accessed, expires_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                seg.object_key,
                seg.cache_key,
                seg.segment_index as i64,
                seg.byte_start as i64,
                seg.byte_end as i64,
                seg.size_bytes as i64,
                seg.created_at,
                seg.last_accessed,
                seg.expires_at,
            ],
        )?;
        Ok(())
    }

    pub fn get_r2_segment(
        &self,
        cache_key: &str,
        segment_index: u64,
        now: i64,
    ) -> Result<Option<R2SegmentRecord>, AppError> {
        let conn = self.conn.lock().unwrap();
        let v = conn
            .query_row(
                "SELECT object_key, cache_key, segment_index, byte_start, byte_end,
                        size_bytes, created_at, last_accessed, expires_at
                 FROM r2_segments
                 WHERE cache_key = ?1 AND segment_index = ?2 AND expires_at > ?3",
                params![cache_key, segment_index as i64, now],
                row_to_r2_segment,
            )
            .optional()?;
        Ok(v)
    }

    pub fn list_r2_segments(
        &self,
        cache_key: &str,
        now: i64,
    ) -> Result<Vec<R2SegmentRecord>, AppError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT object_key, cache_key, segment_index, byte_start, byte_end,
                    size_bytes, created_at, last_accessed, expires_at
             FROM r2_segments
             WHERE cache_key = ?1 AND expires_at > ?2
             ORDER BY segment_index ASC",
        )?;
        let rows = stmt
            .query_map(params![cache_key, now], row_to_r2_segment)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn touch_r2_segment(&self, object_key: &str, now: i64) -> Result<(), AppError> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE r2_segments SET last_accessed = ?2 WHERE object_key = ?1",
            params![object_key, now],
        )?;
        Ok(())
    }

    pub fn delete_r2_segment(&self, object_key: &str) -> Result<u64, AppError> {
        let conn = self.conn.lock().unwrap();
        let size: Option<i64> = conn
            .query_row(
                "SELECT size_bytes FROM r2_segments WHERE object_key = ?1",
                params![object_key],
                |r| r.get(0),
            )
            .optional()?;
        conn.execute(
            "DELETE FROM r2_segments WHERE object_key = ?1",
            params![object_key],
        )?;
        Ok(size.unwrap_or(0).max(0) as u64)
    }

    pub fn r2_total_bytes(&self) -> Result<u64, AppError> {
        let conn = self.conn.lock().unwrap();
        let total: i64 = conn.query_row(
            "SELECT COALESCE(SUM(size_bytes), 0) FROM r2_segments",
            [],
            |r| r.get(0),
        )?;
        Ok(total.max(0) as u64)
    }

    pub fn list_expired_r2_segments(
        &self,
        now: i64,
        limit: usize,
    ) -> Result<Vec<R2SegmentRecord>, AppError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT object_key, cache_key, segment_index, byte_start, byte_end,
                    size_bytes, created_at, last_accessed, expires_at
             FROM r2_segments
             WHERE expires_at <= ?1
             ORDER BY expires_at ASC, last_accessed ASC
             LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(params![now, limit as i64], row_to_r2_segment)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn list_lru_r2_segments(
        &self,
        limit: usize,
        exclude_object_key: Option<&str>,
    ) -> Result<Vec<R2SegmentRecord>, AppError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT object_key, cache_key, segment_index, byte_start, byte_end,
                    size_bytes, created_at, last_accessed, expires_at
             FROM r2_segments
             WHERE (?1 IS NULL OR object_key != ?1)
             ORDER BY last_accessed ASC, created_at ASC, object_key ASC
             LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(params![exclude_object_key, limit as i64], row_to_r2_segment)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Add an item to the user's "Minha Lista"
    pub fn my_list_add(
        &self,
        media_type: &str,
        tmdb_id: i64,
        title: &str,
        poster_url: Option<&str>,
    ) -> Result<(), AppError> {
        let conn = self.conn.lock().unwrap();
        let now = crate::selection::now_secs() as i64;
        conn.execute(
            "INSERT OR REPLACE INTO my_list(media_type, tmdb_id, title, poster_url, added_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![media_type, tmdb_id, title, poster_url, now],
        )?;
        Ok(())
    }

    /// Remove an item from the user's "Minha Lista"
    pub fn my_list_remove(&self, media_type: &str, tmdb_id: i64) -> Result<usize, AppError> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "DELETE FROM my_list WHERE media_type = ?1 AND tmdb_id = ?2",
            params![media_type, tmdb_id],
        )?;
        Ok(n)
    }

    /// Check if an item is in the user's "Minha Lista"
    pub fn my_list_contains(&self, media_type: &str, tmdb_id: i64) -> Result<bool, AppError> {
        let conn = self.conn.lock().unwrap();
        let exists: bool = conn.query_row(
            "SELECT 1 FROM my_list WHERE media_type = ?1 AND tmdb_id = ?2 LIMIT 1",
            params![media_type, tmdb_id],
            |_| Ok(true),
        ).optional()?.is_some();
        Ok(exists)
    }

    /// Get all items in the user's "Minha Lista"
    pub fn my_list_get_all(&self) -> Result<Vec<MyListItem>, AppError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, media_type, tmdb_id, title, poster_url, added_at FROM my_list ORDER BY added_at DESC"
        )?;
        let items = stmt.query_map([], |r| {
            Ok(MyListItem {
                id: r.get(0)?,
                media_type: r.get(1)?,
                tmdb_id: r.get(2)?,
                title: r.get(3)?,
                poster_url: r.get(4)?,
                added_at: r.get(5)?,
            })
        })?.collect::<Result<Vec<_>, _>>()?;
        Ok(items)
    }

    /// Get items in the user's "Minha Lista" filtered by media type
    pub fn my_list_get_by_type(&self, media_type: &str) -> Result<Vec<MyListItem>, AppError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, media_type, tmdb_id, title, poster_url, added_at FROM my_list WHERE media_type = ?1 ORDER BY added_at DESC"
        )?;
        let items = stmt.query_map(params![media_type], |r| {
            Ok(MyListItem {
                id: r.get(0)?,
                media_type: r.get(1)?,
                tmdb_id: r.get(2)?,
                title: r.get(3)?,
                poster_url: r.get(4)?,
                added_at: r.get(5)?,
            })
        })?.collect::<Result<Vec<_>, _>>()?;
        Ok(items)
    }
}

fn row_to_r2_stream(r: &rusqlite::Row<'_>) -> rusqlite::Result<R2StreamRecord> {
    Ok(R2StreamRecord {
        cache_token: r.get(0)?,
        stream_token: r.get(1)?,
        cache_key: r.get(2)?,
        user_hash: r.get(3)?,
        media_kind: r.get(4)?,
        media_id: r.get(5)?,
        season: r.get(6)?,
        episode: r.get(7)?,
        stream_id: r.get(8)?,
        source_kind: r.get(9)?,
        source_ref: r.get(10)?,
        mime_type: r.get(11)?,
        total_size: r.get::<_, i64>(12)?.max(0) as u64,
        created_at: r.get(13)?,
        last_accessed: r.get(14)?,
        expires_at: r.get(15)?,
    })
}

fn row_to_r2_segment(r: &rusqlite::Row<'_>) -> rusqlite::Result<R2SegmentRecord> {
    Ok(R2SegmentRecord {
        object_key: r.get(0)?,
        cache_key: r.get(1)?,
        segment_index: r.get::<_, i64>(2)?.max(0) as u64,
        byte_start: r.get::<_, i64>(3)?.max(0) as u64,
        byte_end: r.get::<_, i64>(4)?.max(0) as u64,
        size_bytes: r.get::<_, i64>(5)?.max(0) as u64,
        created_at: r.get(6)?,
        last_accessed: r.get(7)?,
        expires_at: r.get(8)?,
    })
}

#[cfg(test)]
mod my_list_tests {
    use super::*;
    use tempfile::tempdir;

    fn create_test_db() -> Db {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db");
        // Leak the tempdir to keep it alive for the test
        std::mem::forget(dir);
        Db::open(&db_path).unwrap()
    }

    #[test]
    fn my_list_add_and_get() {
        let db = create_test_db();
        db.my_list_add("movie", 123, "Test Movie", Some("https://example.com/poster.jpg"))
            .unwrap();
        db.my_list_add("series", 456, "Test Series", None).unwrap();

        let all = db.my_list_get_all().unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].media_type, "series"); // Most recent first
        assert_eq!(all[0].tmdb_id, 456);
        assert_eq!(all[1].media_type, "movie");
        assert_eq!(all[1].tmdb_id, 123);
        assert_eq!(all[1].poster_url, Some("https://example.com/poster.jpg".to_string()));
    }

    #[test]
    fn my_list_contains() {
        let db = create_test_db();
        assert!(!db.my_list_contains("movie", 123).unwrap());

        db.my_list_add("movie", 123, "Test Movie", None).unwrap();
        assert!(db.my_list_contains("movie", 123).unwrap());
        assert!(!db.my_list_contains("movie", 456).unwrap());
        assert!(!db.my_list_contains("series", 123).unwrap());
    }

    #[test]
    fn my_list_remove() {
        let db = create_test_db();
        db.my_list_add("movie", 123, "Test Movie", None).unwrap();
        db.my_list_add("series", 456, "Test Series", None).unwrap();

        let removed = db.my_list_remove("movie", 123).unwrap();
        assert_eq!(removed, 1);

        let all = db.my_list_get_all().unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].tmdb_id, 456);

        let removed = db.my_list_remove("movie", 123).unwrap();
        assert_eq!(removed, 0); // Already removed
    }

    #[test]
    fn my_list_get_by_type() {
        let db = create_test_db();
        db.my_list_add("movie", 123, "Movie 1", None).unwrap();
        db.my_list_add("movie", 456, "Movie 2", None).unwrap();
        db.my_list_add("series", 789, "Series 1", None).unwrap();

        let movies = db.my_list_get_by_type("movie").unwrap();
        assert_eq!(movies.len(), 2);
        assert!(movies.iter().all(|m| m.media_type == "movie"));

        let series = db.my_list_get_by_type("series").unwrap();
        assert_eq!(series.len(), 1);
        assert_eq!(series[0].tmdb_id, 789);
    }

    #[test]
    fn my_list_duplicate_replaces() {
        let db = create_test_db();
        db.my_list_add("movie", 123, "Original Title", None).unwrap();
        db.my_list_add("movie", 123, "Updated Title", Some("https://new-poster.jpg")).unwrap();

        let all = db.my_list_get_all().unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].title, "Updated Title");
        assert_eq!(all[0].poster_url, Some("https://new-poster.jpg".to_string()));
    }
}
