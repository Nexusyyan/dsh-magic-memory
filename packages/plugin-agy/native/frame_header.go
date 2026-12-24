package main

import (
	"fmt"
	"strings"
)

// sanitizeHeaderField strips protocol frame delimiters (\t, \r, \n, and NUL)
// from environment-derived header fields so untrusted values cannot inject
// extra tab columns or terminate the V2 frame header early.
func sanitizeHeaderField(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(trimmed))
	for i := 0; i < len(trimmed); i++ {
		ch := trimmed[i]
		if ch == '\t' || ch == '\r' || ch == '\n' || ch == 0 {
			continue
		}
		b.WriteByte(ch)
	}
	return b.String()
}

// buildV2FrameHeader builds the length-framed V2 wire header:
// `V2\t<bodyBytes>\t<pluginRoot>\t<dbPath>\n`
func buildV2FrameHeader(bodyLen int, pluginRoot string, dbEnv string) string {
	if bodyLen < 0 {
		bodyLen = 0
	}
	safePluginRoot := sanitizeHeaderField(pluginRoot)
	safeDbEnv := sanitizeHeaderField(dbEnv)
	return fmt.Sprintf("V2\t%d\t%s\t%s\n", bodyLen, safePluginRoot, safeDbEnv)
}
