// SPDX-License-Identifier: MIT OR Apache-2.0
//! Verifies that checked-out test fixtures retain their exact byte sequences
//! across platforms (catching unintended CRLF line-ending translation on Windows).

use std::path::Path;

#[test]
fn checkout_fixtures_preserve_lf_and_binary_bytes() {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));

    // Wire and truth fixtures must retain LF line endings without CR injection.
    for rel in [
        "tests/fixtures/wire/success.yaml",
        "tests/fixtures/wire/duplicate.yaml",
        "tests/fixtures/wire/merge-apply.yaml",
        "tests/fixtures/wire/plain-ok.yaml",
        "tests/fixtures/truth/golden.tsv",
    ] {
        let path = manifest_dir.join(rel);
        let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()));
        assert!(
            bytes.contains(&b'\n'),
            "{} must contain LF line endings",
            path.display()
        );
        assert!(
            !bytes.contains(&b'\r'),
            "{} contains CR bytes (line endings were altered on checkout)",
            path.display()
        );
    }

    // Binary / invalid-UTF-8 fixture must retain its exact non-UTF-8 bytes.
    let invalid_utf8 = manifest_dir.join("tests/fixtures/wire/invalid-utf8.yaml");
    let raw = std::fs::read(&invalid_utf8)
        .unwrap_or_else(|e| panic!("read {}: {e}", invalid_utf8.display()));
    assert!(
        std::str::from_utf8(&raw).is_err(),
        "{} must remain invalid UTF-8 after checkout",
        invalid_utf8.display()
    );
    assert!(
        !raw.contains(&b'\r'),
        "{} contains unexpected CR bytes",
        invalid_utf8.display()
    );
}
