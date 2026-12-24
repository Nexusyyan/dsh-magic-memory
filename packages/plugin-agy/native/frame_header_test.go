package main

import (
	"strings"
	"testing"
)

func TestSanitizeHeaderField(t *testing.T) {
	tests := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "plain path unchanged",
			in:   `C:\Users\dev\.magic-memory\memory.db`,
			want: `C:\Users\dev\.magic-memory\memory.db`,
		},
		{
			name: "strips tabs newlines carriage returns and nul",
			in:   "  /plugin\t/spoofed.db\r\n{\"evil\":true}\x00tail  ",
			want: `/plugin/spoofed.db{"evil":true}tail`,
		},
		{
			name: "only delimiters becomes empty",
			in:   "\t\r\n\x00  ",
			want: "",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := sanitizeHeaderField(tc.in)
			if got != tc.want {
				t.Fatalf("sanitizeHeaderField(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestBuildV2FrameHeaderPreventsInjection(t *testing.T) {
	header := buildV2FrameHeader(
		42,
		"/ok/plugin\t/evil.db\n{\"injected\":1}",
		"/real/db\r\n\x00/extra\tfield",
	)

	if !strings.HasSuffix(header, "\n") {
		t.Fatalf("header must end with single LF: %q", header)
	}
	withoutLF := header[:len(header)-1]
	if strings.ContainsAny(withoutLF, "\r\n\x00") {
		t.Fatalf("header body must not contain CR, LF, or NUL: %q", header)
	}
	parts := strings.Split(withoutLF, "\t")
	if len(parts) != 4 {
		t.Fatalf("expected exactly 4 tab-separated fields, got %d: %q", len(parts), parts)
	}
	if parts[0] != "V2" || parts[1] != "42" {
		t.Fatalf("unexpected header prefix: %q", parts)
	}
	if parts[2] != `/ok/plugin/evil.db{"injected":1}` {
		t.Fatalf("unexpected sanitized pluginRoot: %q", parts[2])
	}
	if parts[3] != `/real/db/extrafield` {
		t.Fatalf("unexpected sanitized dbEnv: %q", parts[3])
	}
}
