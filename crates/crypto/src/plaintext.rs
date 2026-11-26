//! Plaintext framing (crypto.md, Plaintexts): the first byte of every envelope's plaintext says
//! how the rest is stored, so large payloads can travel deflated.

use std::io::{Read, Write};

use flate2::Compression;
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;

/// The rest is the content as it is.
const RAW: u8 = 0;
/// The rest is raw DEFLATE (RFC 1951) of the content.
const DEFLATE: u8 = 1;
/// Smaller payloads aren't worth compressing.
const COMPRESS_FROM: usize = 256;
/// Largest plaintext a payload may inflate to, so a hostile one can't fill memory.
const MAX_PLAINTEXT: u64 = 256 * 1024 * 1024;

/// `RAW || content`, or `DEFLATE || deflate(content)` when that is smaller.
pub fn frame(content: &[u8]) -> Vec<u8> {
    if content.len() >= COMPRESS_FROM {
        let mut encoder = DeflateEncoder::new(vec![DEFLATE], Compression::default());
        if encoder.write_all(content).is_ok()
            && let Ok(compressed) = encoder.finish()
            && compressed.len() < content.len() + 1
        {
            return compressed;
        }
    }
    [&[RAW], content].concat()
}

/// The content inside a frame, or `None` for an unknown framing, damaged data or content that
/// inflates past 256 MiB.
pub fn unframe(framed: &[u8]) -> Option<Vec<u8>> {
    let (&format, rest) = framed.split_first()?;
    match format {
        RAW => Some(rest.to_vec()),
        DEFLATE => {
            let mut out = Vec::new();
            DeflateDecoder::new(rest)
                .take(MAX_PLAINTEXT + 1)
                .read_to_end(&mut out)
                .ok()?;
            (out.len() as u64 <= MAX_PLAINTEXT).then_some(out)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_compress_large_plaintexts_only() {
        let small = b"tiny".to_vec();
        assert_eq!(frame(&small)[0], RAW);
        assert_eq!(unframe(&frame(&small)).unwrap(), small);
        let large = "the same words again and again ".repeat(100).into_bytes();
        let framed = frame(&large);
        assert_eq!(framed[0], DEFLATE);
        assert!(framed.len() < large.len() / 4);
        assert_eq!(unframe(&framed).unwrap(), large);
        assert_eq!(unframe(&[9, 1, 2]), None);
        assert_eq!(unframe(&[]), None);
    }
}
