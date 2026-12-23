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

    pub fn catalog_lookup(&self, media_type: &str, tmdb_id: i64) -> Result<Option<String>, AppError> {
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
            params![sel.token, sel.created_at, sel.query, sel.file_json, sel.result_json],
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
