pub fn is_file_header(line: &str) -> bool {
    line.starts_with("diff --git ")
}

pub fn is_hunk_header(line: &str) -> bool {
    line.starts_with("@@ ")
}
