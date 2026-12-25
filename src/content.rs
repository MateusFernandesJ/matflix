use crate::error::AppError;
use crate::r2_cache::MediaKind;

/// Logical playback unit structure supported by a content type.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnitMode {
    Standalone,
    Episodic,
    Course,
    Chapter,
}

/// Validated playback coordinates extracted from route or query parameters.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlaybackUnit {
    Standalone,
    Episodic { season: i32, episode: i32 },
    Course { module: i32, lesson: i32 },
    Chapter { chapter: i32 },
}

impl PlaybackUnit {
    pub fn as_season_episode(self) -> (i32, i32) {
        match self {
            Self::Standalone => (0, 0),
            Self::Episodic { season, episode } => (season, episode),
            Self::Course { module, lesson } => (module, lesson),
            Self::Chapter { chapter } => (1, chapter),
        }
    }
}

/// Canonical content types supported now and reserved for future expansion.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ContentKind {
    Movie,
    Series,
    AnimeMovie,
    AnimeSeries,
    Course,
    Documentary,
    Show,
    Podcast,
}

/// Declarative specification for a content type in the central registry.
#[derive(Clone, Copy, Debug)]
pub struct ContentSpec {
    pub kind: ContentKind,
    /// Stable numeric code embedded into Sqids to avoid cross-type collisions.
    pub code: u64,
    /// Canonical plural URL segment (e.g. `filmes`, `series`, `animes`, `cursos`).
    pub segment: &'static str,
    /// Accepted segment aliases (singular, English, legacy names).
    pub aliases: &'static [&'static str],
    /// Human-readable label in Portuguese.
    pub label: &'static str,
    /// TMDB resource type when backed by TMDB (`movie` or `tv`).
    pub tmdb_type: Option<&'static str>,
    /// SQLite `catalog_items.media_type` value.
    pub catalog_type: &'static str,
    /// R2 cache media kind when R2 caching is supported.
    pub r2_kind: Option<MediaKind>,
    /// Playback sub-unit mode (standalone, episodic, course, chapter).
    pub unit_mode: UnitMode,
    /// Whether this content type is currently implemented for streaming/metadata.
    pub implemented: bool,
    /// Whether this content type uses the anime resolution pipeline.
    pub is_anime: bool,
}

pub static CONTENT_REGISTRY: &[ContentSpec] = &[
    ContentSpec {
        kind: ContentKind::Movie,
        code: 1,
        segment: "filmes",
        aliases: &["filme", "movie", "movies"],
        label: "Filme",
        tmdb_type: Some("movie"),
        catalog_type: "movie",
        r2_kind: Some(MediaKind::Movie),
        unit_mode: UnitMode::Standalone,
        implemented: true,
        is_anime: false,
    },
    ContentSpec {
        kind: ContentKind::Series,
        code: 2,
        segment: "series",
        aliases: &["serie", "tv"],
        label: "Série",
        tmdb_type: Some("tv"),
        catalog_type: "series",
        r2_kind: Some(MediaKind::Series),
        unit_mode: UnitMode::Episodic,
        implemented: true,
        is_anime: false,
    },
    ContentSpec {
        kind: ContentKind::AnimeMovie,
        code: 3,
        segment: "animes",
        aliases: &["anime", "anime-movie", "anime-movies"],
        label: "Anime",
        tmdb_type: Some("movie"),
        catalog_type: "movie",
        r2_kind: Some(MediaKind::AnimeMovie),
        unit_mode: UnitMode::Standalone,
        implemented: true,
        is_anime: true,
    },
    ContentSpec {
        kind: ContentKind::AnimeSeries,
        code: 4,
        segment: "animes",
        aliases: &["anime", "anime-series"],
        label: "Anime",
        tmdb_type: Some("tv"),
        catalog_type: "series",
        r2_kind: Some(MediaKind::AnimeSeries),
        unit_mode: UnitMode::Episodic,
        implemented: true,
        is_anime: true,
    },
    ContentSpec {
        kind: ContentKind::Course,
        code: 5,
        segment: "cursos",
        aliases: &["curso", "course", "courses"],
        label: "Curso",
        tmdb_type: None,
        catalog_type: "course",
        r2_kind: None,
        unit_mode: UnitMode::Course,
        implemented: false,
        is_anime: false,
    },
    ContentSpec {
        kind: ContentKind::Documentary,
        code: 6,
        segment: "documentarios",
        aliases: &["documentario", "documentary", "documentaries"],
        label: "Documentário",
        tmdb_type: None,
        catalog_type: "documentary",
        r2_kind: None,
        unit_mode: UnitMode::Standalone,
        implemented: false,
        is_anime: false,
    },
    ContentSpec {
        kind: ContentKind::Show,
        code: 7,
        segment: "shows",
        aliases: &["show"],
        label: "Show",
        tmdb_type: None,
        catalog_type: "show",
        r2_kind: None,
        unit_mode: UnitMode::Standalone,
        implemented: false,
        is_anime: false,
    },
    ContentSpec {
        kind: ContentKind::Podcast,
        code: 8,
        segment: "podcasts",
        aliases: &["podcast"],
        label: "Podcast",
        tmdb_type: None,
        catalog_type: "podcast",
        r2_kind: None,
        unit_mode: UnitMode::Chapter,
        implemented: false,
        is_anime: false,
    },
];

impl ContentKind {
    pub fn spec(self) -> &'static ContentSpec {
        CONTENT_REGISTRY
            .iter()
            .find(|s| s.kind == self)
            .expect("all ContentKind variants must exist in CONTENT_REGISTRY")
    }

    pub fn code(self) -> u64 {
        self.spec().code
    }

    pub fn segment(self) -> &'static str {
        self.spec().segment
    }

    pub fn from_code(code: u64) -> Option<Self> {
        CONTENT_REGISTRY.iter().find(|s| s.code == code).map(|s| s.kind)
    }

    /// Returns true if the given URL segment (canonical or alias) belongs to this ContentKind.
    pub fn matches_segment(self, raw: &str) -> bool {
        let normalized = raw.trim().to_ascii_lowercase();
        let spec = self.spec();
        spec.segment == normalized || spec.aliases.contains(&normalized.as_str())
    }

    /// Resolves a URL segment to matching ContentKind entries in registry order.
    pub fn candidates_for_segment(raw: &str) -> Vec<Self> {
        let normalized = raw.trim().to_ascii_lowercase();
        if normalized.is_empty() {
            return Vec::new();
        }
        CONTENT_REGISTRY
            .iter()
            .filter(|s| s.segment == normalized || s.aliases.contains(&normalized.as_str()))
            .map(|s| s.kind)
            .collect()
    }

    /// Resolves a URL segment into a concrete ContentKind (using episodic hint for shared namespaces like `/animes`).
    pub fn resolve_segment(raw: &str, has_episode_params: bool) -> Option<Self> {
        let normalized = raw.trim().to_ascii_lowercase();
        if normalized == "anime-movie" || normalized == "anime-movies" {
            return Some(Self::AnimeMovie);
        }
        if normalized == "anime-series" {
            return Some(Self::AnimeSeries);
        }
        let candidates = Self::candidates_for_segment(&normalized);
        if candidates.is_empty() {
            return None;
        }
        if candidates.contains(&Self::AnimeMovie) && candidates.contains(&Self::AnimeSeries) {
            return Some(if has_episode_params {
                Self::AnimeSeries
            } else {
                Self::AnimeMovie
            });
        }
        Some(candidates[0])
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct RawUnitParams {
    pub season: Option<i32>,
    pub episode: Option<i32>,
    pub module: Option<i32>,
    pub lesson: Option<i32>,
    pub chapter: Option<i32>,
}

impl RawUnitParams {
    pub fn has_episodic_hint(self) -> bool {
        self.season.is_some()
            || self.episode.is_some()
            || self.module.is_some()
            || self.lesson.is_some()
            || self.chapter.is_some()
    }

    pub fn resolve(self, kind: ContentKind) -> Result<PlaybackUnit, AppError> {
        match kind.spec().unit_mode {
            UnitMode::Standalone => Ok(PlaybackUnit::Standalone),
            UnitMode::Episodic => {
                let season = self.season.unwrap_or(1);
                let episode = self.episode.unwrap_or(1);
                if season < 0 || episode <= 0 {
                    return Err(AppError::BadRequest(
                        "invalid season or episode parameter".into(),
                    ));
                }
                Ok(PlaybackUnit::Episodic { season, episode })
            }
            UnitMode::Course => {
                let module = self.module.or(self.season).unwrap_or(1);
                let lesson = self.lesson.or(self.episode).unwrap_or(1);
                if module <= 0 || lesson <= 0 {
                    return Err(AppError::BadRequest(
                        "invalid module or lesson parameter".into(),
                    ));
                }
                Ok(PlaybackUnit::Course { module, lesson })
            }
            UnitMode::Chapter => {
                let chapter = self.chapter.or(self.episode).unwrap_or(1);
                if chapter <= 0 {
                    return Err(AppError::BadRequest("invalid chapter parameter".into()));
                }
                Ok(PlaybackUnit::Chapter { chapter })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn registry_codes_are_unique_and_non_zero() {
        let mut codes = HashSet::new();
        for spec in CONTENT_REGISTRY {
            assert!(spec.code > 0);
            assert!(codes.insert(spec.code), "duplicate code {}", spec.code);
            assert_eq!(ContentKind::from_code(spec.code), Some(spec.kind));
        }
    }

    #[test]
    fn segment_resolution_handles_current_and_future_kinds() {
        assert_eq!(
            ContentKind::resolve_segment("filmes", false),
            Some(ContentKind::Movie)
        );
        assert_eq!(
            ContentKind::resolve_segment("series", true),
            Some(ContentKind::Series)
        );
        assert_eq!(
            ContentKind::resolve_segment("animes", false),
            Some(ContentKind::AnimeMovie)
        );
        assert_eq!(
            ContentKind::resolve_segment("animes", true),
            Some(ContentKind::AnimeSeries)
        );
        assert_eq!(
            ContentKind::resolve_segment("cursos", false),
            Some(ContentKind::Course)
        );
        assert_eq!(
            ContentKind::resolve_segment("documentarios", false),
            Some(ContentKind::Documentary)
        );
        assert_eq!(
            ContentKind::resolve_segment("shows", false),
            Some(ContentKind::Show)
        );
        assert_eq!(
            ContentKind::resolve_segment("podcasts", false),
            Some(ContentKind::Podcast)
        );
        assert_eq!(ContentKind::resolve_segment("desconhecido", false), None);
    }

    #[test]
    fn unit_params_validate_bounds() {
        let ok = RawUnitParams {
            season: Some(2),
            episode: Some(5),
            ..Default::default()
        }
        .resolve(ContentKind::Series)
        .unwrap();
        assert_eq!(
            ok,
            PlaybackUnit::Episodic {
                season: 2,
                episode: 5
            }
        );

        let bad = RawUnitParams {
            season: Some(-1),
            episode: Some(1),
            ..Default::default()
        }
        .resolve(ContentKind::Series);
        assert!(matches!(bad, Err(AppError::BadRequest(_))));

        let zero_ep = RawUnitParams {
            season: Some(1),
            episode: Some(0),
            ..Default::default()
        }
        .resolve(ContentKind::AnimeSeries);
        assert!(matches!(zero_ep, Err(AppError::BadRequest(_))));

        let course_unit = RawUnitParams {
            module: Some(3),
            lesson: Some(7),
            ..Default::default()
        }
        .resolve(ContentKind::Course)
        .unwrap();
        assert_eq!(
            course_unit,
            PlaybackUnit::Course {
                module: 3,
                lesson: 7
            }
        );
    }
}
