package main

import (
	"context"
	"reflect"
	"strings"
	"testing"

	"github.com/Andrew05213/applemusic_downloader/utils/lyrics"
)

func TestNativePlayerLyrics(t *testing.T) {
	raw := `<tt><head><p>ignore</p></head><body><div><p begin="00:04.125">声<span>音</span></p><p><span begin="1:02:01.1">Light</span> &amp; dark</p><p begin="12.4s">line</p><p begin="1500ms">ms</p><p>plain</p></div></body></tt>`
	got, err := playerLines(raw)
	want := []playerLine{{Start: 4125, Text: "声音"}, {Start: 3721100, Text: "Light & dark"}, {Start: 12400, Text: "line"}, {Start: 1500, Text: "ms"}, {Start: -1, Text: "plain"}}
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

func TestNativePlayerSyllables(t *testing.T) {
	rows, err := playerLines(`<tt><body><p begin="1s" end="4s"><span begin="1.2s" end="1.5s">你</span><span begin="1.5s" end="2s">好</span>， <span begin="2s" end="3.8s">li<span>ght</span></span>!</p><p><span begin="5s" end="6s">夜</span></p><p begin="7s"><span begin="7s" end="7.8s">A</span><span begin="7.5s" end="8s">B</span></p></body></tt>`)
	if err != nil || len(rows) != 3 {
		t.Fatal(err)
	}
	want := []playerWord{{1200, 1500, "你"}, {1500, 2000, "好"}, {-1, -1, "，"}, {2000, 3800, " light"}, {-1, -1, "!"}}
	if !reflect.DeepEqual(rows[0].Words, want) || rows[0].Text != "你好， light!" || rows[0].End != 4000 || rows[1].Start != 5000 || rows[1].End != 6000 || rows[2].Words != nil || rows[2].Text != "AB" {
		t.Fatalf("%+v", rows)
	}
}

func TestNativePlayerLyricFallback(t *testing.T) {
	for _, status := range []int{200, 404, 401, 403, 429} {
		var calls []string
		rows := fetchPlayerLines(context.Background(), func(_ context.Context, kind string) (string, error) {
			calls = append(calls, kind)
			if kind == "syllable-lyrics" && status != 200 {
				return "", &lyrics.HTTPStatusError{StatusCode: status}
			}
			return "<body><p>plain</p></body>", nil
		})
		if calls[0] != "syllable-lyrics" || (len(calls) > 1) != (status == 404) || (status == 404 && calls[1] != "lyrics") || (len(rows) > 0) != (status == 200 || status == 404) {
			t.Fatalf("%d %v", status, calls)
		}
	}
}
