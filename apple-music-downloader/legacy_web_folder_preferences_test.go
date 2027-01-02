package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
)

func TestNativeFolderPreferenceRoundTripPreservesLegacyWebContract(t *testing.T) {
	store, err := OpenJobStore(filepath.Join(t.TempDir(), "jobs.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	manager, err := NewJobManager(store, completedJobExecutor{})
	if err != nil {
		t.Fatal(err)
	}
	deps := JobAPIDependencies{OutputDir: t.TempDir()}
	native, web := NewJobAPI(manager, deps), NewJobAPI(manager, deps)
	web.settings = legacyWebJobSettings{manager}
	call := func(api *JobAPI, method string, values map[string]any) map[string]any {
		t.Helper()
		raw, err := json.Marshal(values)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(method, "/api/v1/settings/download", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		res := httptest.NewRecorder()
		api.handleDownloadPreferences(res, req)
		var reply DownloadPreferencesSetting
		if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &reply) != nil {
			t.Fatalf("unexpected settings receipt: %d %s", res.Code, res.Body.String())
		}
		var receipt struct{ Settings, Defaults map[string]any }
		if err := json.Unmarshal(res.Body.Bytes(), &receipt); err != nil {
			t.Fatal(err)
		}
		if api == web {
			for _, fields := range []map[string]any{receipt.Settings, receipt.Defaults} {
				if _, present := fields["folderFormat"]; present {
					t.Fatal("legacy Web cannot accept the native folder template key")
				}
				if _, present := fields["audioIntegrityPolicy"]; present {
					t.Fatal("legacy Web cannot accept the native audio integrity policy key")
				}
			}
		}
		return receipt.Settings
	}
	initial := call(native, http.MethodGet, nil)
	initial["folderFormat"] = "{artist} - {album}"
	initial["audioIntegrityPolicy"] = "strict_lossless"
	call(native, http.MethodPut, initial)

	webSave := call(web, http.MethodGet, nil)
	webSave["downloadRegion"] = "cn"
	call(web, http.MethodPut, webSave)
	saved := call(native, http.MethodGet, nil)
	if saved["folderFormat"] != "{artist} - {album}" || saved["audioIntegrityPolicy"] != "strict_lossless" || saved["downloadRegion"] != "cn" {
		t.Fatal("Web changed a native-only preference or failed to save its supported field")
	}
}
