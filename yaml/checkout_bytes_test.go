// SPDX-License-Identifier: MIT OR Apache-2.0

package yaml_test

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

// TestCheckoutVectorBytes verifies that committed conformance vector files
// retain exact LF line endings without CRLF translation across platforms.
func TestCheckoutVectorBytes(t *testing.T) {
	files := []string{
		filepath.Join("..", "conformance", "vectors", "cases.jsonl"),
		filepath.Join("..", "conformance", "vectors", "cases-expected.jsonl"),
		filepath.Join("..", "conformance", "vectors", "wire-decode-cases.jsonl"),
		filepath.Join("..", "conformance", "pins", "yaml-test-suite-2022-01-17.json"),
	}
	for _, path := range files {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("read %s: %v", path, err)
		}
		if !bytes.Contains(raw, []byte{'\n'}) {
			t.Fatalf("%s: expected LF line endings", path)
		}
		if bytes.Contains(raw, []byte{'\r'}) {
			t.Fatalf("%s: contains CR bytes (line endings altered on checkout)", path)
		}
	}
}
