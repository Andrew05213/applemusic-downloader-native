package config

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestFolderTemplateContract(t *testing.T) {
	for _, template := range []string{"", "{artist} - {album}", "[{year}] {album} [{id} {codec}]", "My Music"} {
		if !ValidateFolderTemplate(template) {
			t.Errorf("rejected %q", template)
		}
	}
	for _, template := range []string{".. ", " . ", `..\{album}`, "/{album}", "{artist}/{album}", "C:{album}", "{title}", "{year:04d}", "a\nb", "{album", strings.Repeat("歌", 86)} {
		if ValidateFolderTemplate(template) {
			t.Errorf("accepted %q", template)
		}
	}
	for _, tc := range []struct{ format, title, id, want string }{
		{"{artist} - {album} {year} {codec} {id}", "专:辑", "123", "歌_手 - 专_辑 2025 FLAC 123"},
		{"{album}", "NUL .txt", "123", "_NUL .txt"},
		{"{album}", "LPT¹", "123", "_LPT¹"},
		{"{album}", "{id}/x\x00", "123", "{id}_x_"},
		{"{album}", ".. ", "../x", "collection-.._x"},
	} {
		if got := RenderCollectionFolder(tc.format, "歌/手", tc.title, "2025", tc.id, "FLAC"); got != tc.want {
			t.Errorf("got %q want %q", got, tc.want)
		}
	}
	if got := RenderCollectionFolder("{year}", "", "Mix", "", "123", ""); got != "Mix" {
		t.Fatalf("missing metadata lost collection title: %q", got)
	}
	if got := RenderCollectionFolder("{album}", "", strings.Repeat("歌🎵", 200), "", "", ""); len(got) > 220 || !utf8.ValidString(got) {
		t.Fatal("long folder is not bounded/valid UTF-8")
	}
}

func TestFolderPreferenceAcceptsOlderDocument(t *testing.T) {
	cfg := Defaults()
	p := PreferencesFromConfig(cfg)
	p.DownloadRegion, p.SongFileFormat = "cn", "{title}"
	data, _ := json.Marshal(p)
	var fields map[string]json.RawMessage
	_ = json.Unmarshal(data, &fields)
	delete(fields, "folderFormat")
	legacy, _ := json.Marshal(fields)
	got, err := ParseDownloadPreferences(string(legacy))
	if err != nil || got != p || got.FolderFormat != "" {
		t.Fatalf("older settings lost: %+v, %v", got, err)
	}
	for _, raw := range []string{"null", "123", `"../../{album}"`, `"{token}"`} {
		fields["folderFormat"] = json.RawMessage(raw)
		data, _ = json.Marshal(fields)
		if _, err := ParseDownloadPreferences(string(data)); err == nil {
			t.Errorf("accepted invalid folderFormat %s", raw)
		}
	}
}
