//! Line ranges and the text between them.

use std::fmt;

/// The help text shown by `--help`.
const USAGE: &str = r#"
Usage: skepsis [OPTIONS] < patch

Options:
  --send <command>   pipe each comment to a shell command
  --split            start side by side
  --theme <name>     color theme (default: "github-dark")

Keys:
  j k     next or previous line
  q       quit
"#;

/*
 * Ranges are half-open: `start` is in the range and `end` is not.
 * An empty range has `start == end`, and `merge` drops it.
 */
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Range {
    pub start: usize,
    pub end: usize,
}

impl Range {
    pub fn new(start: usize, end: usize) -> Self {
        assert!(start <= end, "start {start} after end {end}");
        Self { start, end }
    }

    pub fn len(&self) -> usize {
        self.end - self.start
    }

    pub fn is_empty(&self) -> bool {
        self.start == self.end
    }

    /// Whether the ranges share at least one line.
    pub fn overlaps(&self, other: &Range) -> bool {
        self.start < other.end && other.start < self.end
    }
}

impl fmt::Display for Range {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}..{}", self.start, self.end)
    }
}

/// Merge overlapping and touching ranges, in order.
pub fn merge(mut ranges: Vec<Range>) -> Vec<Range> {
    ranges.retain(|r| !r.is_empty());
    ranges.sort_by_key(|r| r.start);
    let mut out: Vec<Range> = Vec::with_capacity(ranges.len());
    for r in ranges {
        match out.last_mut() {
            Some(last) if r.start <= last.end => last.end = last.end.max(r.end),
            _ => out.push(r),
        }
    }
    out
}
