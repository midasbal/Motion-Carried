//! Reads one request per line on stdin and writes one answer per line on stdout (see `answer`).
//! A line that cannot be answered prints `error: <reason>`; the exit status is 0 unless stdin fails.

use std::io::{self, BufRead, Write};

fn main() -> io::Result<()> {
    let stdin = io::stdin();
    let mut out = io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line?;
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        match digest_check::answer(line) {
            Ok(a) => writeln!(out, "{a}")?,
            Err(e) => writeln!(out, "error: {e}")?,
        }
    }
    Ok(())
}
