package config

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestPreferencesRoundTripAndStrictValidation(t *testing.T) {
	p := PreferencesFromConfig(Defaults())
	if p.AudioIntegrityPolicy != AudioIntegrityCompatible {
		t.Fatal("new installs must default to compatible audio integrity policy")
	}
	p.DownloadRegion = "cn"
	p.MetadataRegion = "us"
	p.LyricsRegion = "jp"
	p.SaveLyrics = false
	p.EmbedLyrics = false
	data, _ := json.Marshal(p)
	parsed, err := ParseDownloadPreferences(string(data))
	if err != nil || parsed != p {
		t.Fatalf("roundtrip err=%v", err)
	}
	cfg := Defaults()
	cfg.MediaUserToken = "sentinel-secret"
	p.Apply(&cfg)
	if cfg.SaveLrcFile || cfg.EmbedLrc || cfg.MediaUserToken != "sentinel-secret" || cfg.DownloadRegion != "cn" {
		t.Fatal("snapshot not applied or secret modified")
	}
	if cfg.AudioIntegrityPolicy != AudioIntegrityCompatible {
		t.Fatal("audio integrity policy not applied")
	}
	p.AudioIntegrityPolicy = AudioIntegrityStrictLossless
	strictData, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	if parsed, err := ParseDownloadPreferences(string(strictData)); err != nil || parsed.AudioIntegrityPolicy != AudioIntegrityStrictLossless {
		t.Fatalf("strict policy round trip = %+v, %v", parsed, err)
	}
	var legacy map[string]any
	if json.Unmarshal(data, &legacy) != nil {
		t.Fatal("decode preference fixture")
	}
	delete(legacy, "audioIntegrityPolicy")
	legacyData, _ := json.Marshal(legacy)
	if parsed, err := ParseDownloadPreferences(string(legacyData)); err != nil || parsed.AudioIntegrityPolicy != AudioIntegrityCompatible {
		t.Fatalf("legacy preferences without policy = %+v, %v", parsed, err)
	}
	legacy["audioIntegrityPolicy"] = "invalid"
	badPolicy, _ := json.Marshal(legacy)
	if _, err := ParseDownloadPreferences(string(badPolicy)); err == nil {
		t.Fatal("invalid audio integrity policy accepted")
	}
	for _, raw := range []string{`{}`, `null`, string(data) + ` {}`, strings.Replace(string(data), `"cn"`, `"cn/evil"`, 1), strings.TrimSuffix(string(data), "}") + `,"mediaUserToken":"sentinel-secret"}`} {
		if _, err := ParseDownloadPreferences(raw); err == nil {
			t.Fatal("invalid preferences accepted")
		}
	}
	if strings.Contains(string(data), "sentinel") {
		t.Fatal("secret serialized")
	}
	if _, err := ParseDownloadPreferences(strings.TrimSuffix(string(data), "}") + `,"downloadRegion":"us"}`); err == nil {
		t.Fatal("duplicate field accepted")
	}
	loaded, _, err := Load(LoadOptions{WorkDir: t.TempDir(), Env: map[string]string{PreferencesEnvironment: string(data)}})
	if err != nil || loaded.SaveLrcFile || loaded.MetadataRegion != "us" || loaded.LyricsRegion != "jp" {
		t.Fatal("child loader ignored preference snapshot")
	}
}
