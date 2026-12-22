//! The same checker as plain WebAssembly exports, for the web app. There is no binding generator:
//! the page writes one request line into memory, calls `answer_line`, and reads one answer line
//! back, exactly the lines `main.rs` reads and writes (see `answer` in `lib.rs`).
//!
//! Memory protocol (all sizes in bytes):
//!  * `alloc(n)` gives a block of `n` bytes the page may write a request into;
//!  * `answer_line(ptr, n)` reads the request at `ptr` (and frees it), and returns a block that
//!    holds the answer's length as four little-endian bytes followed by the answer's UTF-8 text;
//!  * `release(ptr, n)` frees a block of `n` bytes: the answer's block is 4 plus its length.
//!
//! Nothing here reads a clock, a random source or the network.

use crate::answer;

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()).cast::<u8>()
}

/// # Safety
/// `ptr` and `len` must be exactly a block that `alloc` or `answer_line` handed out, once.
#[no_mangle]
pub unsafe extern "C" fn release(ptr: *mut u8, len: usize) {
    drop(Box::from_raw(core::ptr::slice_from_raw_parts_mut(ptr, len)));
}

/// # Safety
/// `ptr` and `len` must be a block from `alloc` that holds the request, and is not used again.
#[no_mangle]
pub unsafe extern "C" fn answer_line(ptr: *mut u8, len: usize) -> *mut u8 {
    let request = Box::from_raw(core::ptr::slice_from_raw_parts_mut(ptr, len));
    let reply = match core::str::from_utf8(&request) {
        Ok(line) => match answer(line.trim()) {
            Ok(a) => a,
            Err(e) => format!("error: {e}"),
        },
        Err(_) => "error: the request is not text".to_string(),
    };
    drop(request);
    let mut out = Vec::with_capacity(4 + reply.len());
    out.extend_from_slice(&(reply.len() as u32).to_le_bytes());
    out.extend_from_slice(reply.as_bytes());
    Box::into_raw(out.into_boxed_slice()).cast::<u8>()
}
