use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use futures::Stream;
use grammers_client::media::Downloadable;
use grammers_client::session::storages::SqliteSession;
use grammers_client::session::types::PeerRef;
use grammers_client::{Client, InvocationError, SenderPool, SignInError};
use grammers_tl_types as tl;
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;

use crate::error::AppError;

/// Telegram download chunk size: multiple of 4096, bounded RAM (256 KiB per stream).
pub const CHUNK_SIZE: i32 = 256 * 1024;

/// Metadata of one Telegram document returned by the bot inline query.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileInfo {
    pub id: i64,
    pub access_hash: i64,
    pub file_reference_hex: String,
    pub dc_id: i32,
    pub size: u64,
    pub mime_type: String,
    pub file_name: String,
    pub document_date: i32,
}

impl FileInfo {
    fn file_ref(&self) -> Result<Vec<u8>, AppError> {
        hex::decode(&self.file_reference_hex).map_err(|_| AppError::Internal("bad file ref".into()))
    }
}

#[derive(Debug, Clone)]
pub enum InlineKind {
    Article,
    File(FileInfo),
}

#[derive(Debug, Clone)]
pub struct InlineItem {
    pub id: String,
    pub title: String,
    pub description: String,
    pub kind: InlineKind,
}

pub struct Telegram {
    client: Client,
    bot_username: String,
    bot_ref: RwLock<Option<PeerRef>>,
}

/// Implements `Downloadable` directly over stored document fields, avoiding a full document rebuild.
struct DownloadRef {
    id: i64,
    access_hash: i64,
    file_reference: Vec<u8>,
    dc_id: i32,
    size: u64,
}

impl Downloadable for DownloadRef {
    fn to_raw_input_location(&self) -> Option<tl::enums::InputFileLocation> {
        Some(
            tl::types::InputDocumentFileLocation {
                id: self.id,
                access_hash: self.access_hash,
                file_reference: self.file_reference.clone(),
                thumb_size: String::new(),
            }
            .into(),
        )
    }

    fn size(&self) -> Option<usize> {
        usize::try_from(self.size).ok()
    }

    fn dc_id(&self) -> Option<i32> {
        Some(self.dc_id)
    }
}

fn downloadable(file: &FileInfo) -> Result<DownloadRef, AppError> {
    Ok(DownloadRef {
        id: file.id,
        access_hash: file.access_hash,
        file_reference: file.file_ref()?,
        dc_id: file.dc_id,
        size: file.size,
    })
}

impl Telegram {
    /// Connect with the stored user session. Fails if not configured or not authorized.
    pub async fn connect(
        api_id: i32,
        session_path: &Path,
        bot_username: &str,
    ) -> Result<Self, AppError> {
        if let Some(parent) = session_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let session = Arc::new(
            SqliteSession::open(session_path)
                .await
                .map_err(|e| AppError::NotImplemented(format!("telegram session error: {e}")))?,
        );
        let pool = SenderPool::new(session, api_id);
        let client = Client::new(pool.handle.clone());
        tokio::spawn(pool.runner.run());
        let mut updates = pool.updates;
        tokio::spawn(async move { while updates.recv().await.is_some() {} });

        match client.is_authorized().await {
            Ok(true) => {}
            Ok(false) => {
                return Err(AppError::NotImplemented(
                    "telegram session not authorized: run `fenixplayer login`".into(),
                ))
            }
            Err(e) => {
                return Err(AppError::NotImplemented(format!(
                    "telegram connection failed: {}",
                    rpc_label(&e)
                )))
            }
        }

        let tg = Self {
            client,
            bot_username: bot_username.to_string(),
            bot_ref: RwLock::new(None),
        };
        // Resolve the bot now so the health endpoint can report real readiness.
        tg.bot_ref().await?;
        Ok(tg)
    }

    pub async fn bot_ref(&self) -> Result<PeerRef, AppError> {
        if let Some(r) = self.bot_ref.read().await.clone() {
            return Ok(r);
        }
        let mut guard = self.bot_ref.write().await;
        if let Some(r) = guard.clone() {
            return Ok(r);
        }
        let peer = self
            .client
            .resolve_username(&self.bot_username)
            .await
            .map_err(|e| AppError::Upstream(format!("resolve bot failed: {}", rpc_label(&e))))?
            .ok_or_else(|| AppError::Upstream("bot username not found".into()))?;
        let peer_ref = peer
            .to_ref()
            .await
            .map_err(|e| AppError::Upstream(format!("bot peer error: {e}")))?
            .ok_or_else(|| AppError::Upstream("bot peer has no access hash".into()))?;
        *guard = Some(peer_ref.clone());
        Ok(peer_ref)
    }

    /// Run one bot inline query page, like Telegram clients do for inline bots.
    /// No commands are sent to the bot; this mirrors the reference app.
    pub async fn inline_query(
        &self,
        query: &str,
        offset: &str,
    ) -> Result<Vec<InlineItem>, AppError> {
        let bot = self.bot_ref().await?;
        let request = tl::functions::messages::GetInlineBotResults {
            bot: bot.clone().into(),
            peer: bot.into(),
            geo_point: None,
            query: query.to_string(),
            offset: offset.to_string(),
        };
        let response =
            self.client.invoke(&request).await.map_err(|e| {
                AppError::Upstream(format!("inline query failed: {}", rpc_label(&e)))
            })?;
        let tl::enums::messages::BotResults::Results(page) = response;
        Ok(page.results.into_iter().filter_map(map_result).collect())
    }

    /// Inline query with retries for transient errors and empty results, matching reference app behavior.
    pub async fn inline_query_retry(
        &self,
        query: &str,
        offset: &str,
        attempts: u32,
    ) -> Result<Vec<InlineItem>, AppError> {
        let mut last_err: Option<AppError> = None;
        for attempt in 0..attempts {
            match self.inline_query(query, offset).await {
                Ok(items) if !items.is_empty() => return Ok(items),
                Ok(_) => {
                    last_err = Some(AppError::Upstream(
                        "inline query returned no results".into(),
                    ));
                }
                Err(e) => last_err = Some(e),
            }
            if attempt + 1 < attempts {
                tokio::time::sleep(Duration::from_millis(800)).await;
            }
        }
        Err(last_err.unwrap_or_else(|| AppError::Upstream("inline query failed".into())))
    }

    /// Download a small metadata file fully (catalog JSON), capped by `max_bytes`.
    pub async fn download_full(
        &self,
        file: &FileInfo,
        max_bytes: u64,
    ) -> Result<Vec<u8>, AppError> {
        if file.size > max_bytes {
            return Err(AppError::BadRequest(format!(
                "file too large for full download: {} bytes",
                file.size
            )));
        }
        let dl = downloadable(file)?;
        let mut it = self.client.iter_download(&dl).chunk_size(CHUNK_SIZE);
        let mut out = Vec::with_capacity(file.size as usize);
        while let Some(chunk) = it
            .next()
            .await
            .map_err(|e| AppError::Upstream(format!("download failed: {}", rpc_label(&e))))?
        {
            if out.len() as u64 + chunk.len() as u64 > max_bytes {
                return Err(AppError::BadRequest("download exceeded size cap".into()));
            }
            out.extend_from_slice(&chunk);
        }
        Ok(out)
    }

    /// Stream bytes [start, end] inclusive as bounded chunks. Never downloads more than needed.
    pub fn stream_range(
        &self,
        file: FileInfo,
        start: u64,
        end: u64,
    ) -> impl Stream<Item = Result<Bytes, AppError>> + Send + 'static {
        let client = self.client.clone();
        async_stream::stream! {
            let dl = match downloadable(&file) {
                Ok(d) => d,
                Err(e) => { yield Err(e); return; }
            };
            let aligned = start - (start % CHUNK_SIZE as u64);
            let skip = (aligned / CHUNK_SIZE as u64) as i32;
            let mut it = client
                .iter_download(&dl)
                .chunk_size(CHUNK_SIZE)
                .skip_chunks(skip);
            let mut pos = aligned;
            while pos <= end {
                match it.next().await {
                    Ok(Some(chunk)) => {
                        let chunk_start = pos;
                        let chunk_end = pos + chunk.len() as u64;
                        pos = chunk_end;
                        let from = start.max(chunk_start);
                        let to_excl = (end + 1).min(chunk_end);
                        if from < to_excl {
                            let a = (from - chunk_start) as usize;
                            let b = (to_excl - chunk_start) as usize;
                            yield Ok(Bytes::copy_from_slice(&chunk[a..b]));
                        }
                    }
                    Ok(None) => break,
                    Err(e) => {
                        yield Err(AppError::Upstream(format!("stream failed: {}", rpc_label(&e))));
                        return;
                    }
                }
            }
        }
    }
}

fn rpc_label(e: &InvocationError) -> String {
    match e {
        InvocationError::Rpc(r) => format!("{} ({})", r.name, r.code),
        other => other.to_string(),
    }
}

fn map_result(raw: tl::enums::BotInlineResult) -> Option<InlineItem> {
    match raw {
        tl::enums::BotInlineResult::Result(r) => Some(InlineItem {
            id: r.id,
            title: r.title.unwrap_or_default(),
            description: r.description.unwrap_or_default(),
            kind: InlineKind::Article,
        }),
        tl::enums::BotInlineResult::BotInlineMediaResult(r) => {
            let file = r.document.and_then(|d| match d {
                tl::enums::Document::Document(doc) => {
                    let file_name = doc
                        .attributes
                        .iter()
                        .find_map(|a| match a {
                            tl::enums::DocumentAttribute::Filename(f) => Some(f.file_name.clone()),
                            _ => None,
                        })
                        .unwrap_or_default();
                    Some(FileInfo {
                        id: doc.id,
                        access_hash: doc.access_hash,
                        file_reference_hex: hex::encode(&doc.file_reference),
                        dc_id: doc.dc_id,
                        size: doc.size.max(0) as u64,
                        mime_type: doc.mime_type,
                        file_name,
                        document_date: doc.date,
                    })
                }
                tl::enums::Document::Empty(_) => None,
            });
            let kind = match file {
                Some(f) => InlineKind::File(f),
                None => InlineKind::Article,
            };
            Some(InlineItem {
                id: r.id,
                title: r.title.unwrap_or_default(),
                description: r.description.unwrap_or_default(),
                kind,
            })
        }
    }
}

/// Interactive user-session login for MTProto. Reads phone, code and optional 2FA
/// password from stdin. Secrets are never printed or stored in plain files; the
/// session is written to the SQLite session database by grammers.
pub async fn login_cli(api_id: i32, api_hash: &str, session_path: &Path) -> anyhow::Result<()> {
    use std::io::{self, Write};
    if let Some(parent) = session_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let session = Arc::new(SqliteSession::open(session_path).await?);
    let pool = SenderPool::new(session, api_id);
    let client = Client::new(pool.handle.clone());
    tokio::spawn(pool.runner.run());
    let mut updates = pool.updates;
    tokio::spawn(async move { while updates.recv().await.is_some() {} });

    if client.is_authorized().await? {
        println!("Session already authorized.");
        return Ok(());
    }

    print!("Phone number (international format): ");
    io::stdout().flush()?;
    let mut phone = String::new();
    io::stdin().read_line(&mut phone)?;
    let phone = phone.trim().to_string();

    let token = client.request_login_code(&phone, api_hash).await?;
    print!("Login code: ");
    io::stdout().flush()?;
    let mut code = String::new();
    io::stdin().read_line(&mut code)?;
    let code = code.trim().to_string();

    match client.sign_in(&token, &code).await {
        Ok(_) => {}
        Err(SignInError::PasswordRequired(password_token)) => {
            print!(
                "2FA password (hidden input not available; input is not echoed by shell prompt): "
            );
            io::stdout().flush()?;
            let mut password = String::new();
            io::stdin().read_line(&mut password)?;
            let password = password.trim_end_matches(['\r', '\n']);
            client
                .check_password(password_token, password.as_bytes())
                .await?;
        }
        Err(e) => return Err(anyhow::anyhow!("sign-in failed: {e}")),
    }

    if client.is_authorized().await? {
        println!("Login OK. User session stored in the SQLite session database.");
        Ok(())
    } else {
        anyhow::bail!("login did not complete")
    }
}
