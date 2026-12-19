package main

import (
	"reflect"
	"strings"
	"testing"
)

func TestNativePlayerLyrics(t *testing.T) {
	raw := `<tt><head><p>ignore</p></head><body><div><p begin="00:04.125">声<span>音</span></p><p><span begin="1:02:01.1">Light</span> &amp; dark</p><p begin="12.4s">line</p><p begin="1500ms">ms</p><p>plain</p></div></body></tt>`
	got, err := playerLines(raw)
	want := []playerLine{{4125, "声音"}, {3721100, "Light & dark"}, {12400, "line"}, {1500, "ms"}, {-1, "plain"}}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("%+v %v", got, err)
	}
	for _, v := range []string{"NaN", "00:60", "-1", "Inf", "1x"} {
		if playerTime(v) != -1 {
			t.Fatal(v)
		}
	}
	for _, v := range []string{"<body><p>bad", "<body><p>" + strings.Repeat("x", 8193) + "</p></body>"} {
		if _, err := playerLines(v); err == nil {
			t.Fatal("expected rejection")
		}
	}
}
