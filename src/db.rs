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
}
