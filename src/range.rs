/// Byte-range parsing for HTTP Range requests. Supports a single range:
/// `bytes=start-end`, `bytes=start-`, `bytes=-suffix`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ByteRange {
    pub start: u64,
    pub end: u64,
}

impl ByteRange {
    #[cfg(test)]
    pub fn len(&self) -> u64 {
        self.end - self.start + 1
    }
}

pub enum RangeParse {
    None,
    Single(ByteRange),
    Unsatisfiable,
}

pub fn parse_range(header: Option<&str>, total: u64) -> RangeParse {
    let Some(raw) = header else {
        return RangeParse::None;
    };
    let Some(spec) = raw.trim().strip_prefix("bytes=") else {
        return RangeParse::None;
    };
    // Multiple ranges are not supported; serve the first one.
    let first = spec.split(',').next().unwrap_or("").trim();
    let Some((a, b)) = first.split_once('-') else {
        return RangeParse::Unsatisfiable;
    };
    if total == 0 {
        return RangeParse::Unsatisfiable;
    }
    let (start, end) = if a.is_empty() {
        // suffix: last N bytes
        let Ok(suffix) = b.trim().parse::<u64>() else {
            return RangeParse::Unsatisfiable;
        };
        if suffix == 0 {
            return RangeParse::Unsatisfiable;
        }
        let s = total.saturating_sub(suffix);
        (s, total - 1)
    } else {
        let Ok(start) = a.trim().parse::<u64>() else {
            return RangeParse::Unsatisfiable;
        };
        let end = if b.trim().is_empty() {
            total - 1
        } else {
            match b.trim().parse::<u64>() {
                Ok(e) => e.min(total - 1),
                Err(_) => return RangeParse::Unsatisfiable,
            }
        };
        if start >= total || start > end {
            return RangeParse::Unsatisfiable;
        }
        (start, end)
    };
    RangeParse::Single(ByteRange { start, end })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_header() {
        assert!(matches!(parse_range(None, 100), RangeParse::None));
    }
    #[test]
    fn start_end() {
        match parse_range(Some("bytes=10-19"), 100) {
            RangeParse::Single(r) => assert_eq!((r.start, r.end, r.len()), (10, 19, 10)),
            _ => panic!(),
        }
    }
    #[test]
    fn open_end() {
        match parse_range(Some("bytes=90-"), 100) {
            RangeParse::Single(r) => assert_eq!((r.start, r.end), (90, 99)),
            _ => panic!(),
        }
    }
    #[test]
    fn suffix() {
        match parse_range(Some("bytes=-10"), 100) {
            RangeParse::Single(r) => assert_eq!((r.start, r.end), (90, 99)),
            _ => panic!(),
        }
    }
    #[test]
    fn clamps_end() {
        match parse_range(Some("bytes=50-500"), 100) {
            RangeParse::Single(r) => assert_eq!((r.start, r.end), (50, 99)),
            _ => panic!(),
        }
    }
    #[test]
    fn out_of_bounds() {
        assert!(matches!(
            parse_range(Some("bytes=100-"), 100),
            RangeParse::Unsatisfiable
        ));
    }
    #[test]
    fn suffix_larger_than_file() {
        match parse_range(Some("bytes=-500"), 100) {
            RangeParse::Single(r) => assert_eq!((r.start, r.end), (0, 99)),
            _ => panic!(),
        }
    }
}
