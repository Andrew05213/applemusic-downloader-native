package guestagent

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Andrew05213/applemusic_downloader/internal/nativeauth"
)

func TestClearSessionRemovesOnlyLiteTokenFiles(t *testing.T) {
	base := t.TempDir()
	r := NewLiteRunner(base)
	credentials := []string{"MUSIC_TOKEN", "token_cache.json", "DEV_TOKEN", "STOREFRONT_ID"}
	for _, name := range append(credentials, "ANDROID_ID", "unrelated") {
		if err := os.WriteFile(filepath.Join(base, name), []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 2; i++ {
		if err := r.ClearSession(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if r.HasSession() || NewLiteRunner(base).HasSession() {
		t.Fatal("session still exists after clearing or recreating runner")
	}
	for _, name := range credentials {
		if _, err := os.Lstat(filepath.Join(base, name)); !os.IsNotExist(err) {
			t.Fatalf("credential was not removed: %s", name)
		}
	}
	for _, name := range []string{"ANDROID_ID", "unrelated"} {
		if data, err := os.ReadFile(filepath.Join(base, name)); err != nil || string(data) != "fixture" {
			t.Fatalf("non-session data was changed: %s", name)
		}
	}
}

func TestGuestSignOutRequiresCapabilityAndDisablesSessionRestore(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	if err := os.WriteFile(filepath.Join(base, "MUSIC_TOKEN"), []byte("synthetic-token"), 0600); err != nil {
		t.Fatal(err)
	}
	runner := NewLiteRunner(base)
	manager := nativeauth.New(runner, nil)
	defer manager.Close()
	capability := strings.Repeat("a", 64)
	server, err := NewServer(ctx, capability, manager, func(http.ResponseWriter, *http.Request) error { return nil }, func() {})
	if err != nil {
		t.Fatal(err)
	}
	request := func(method, path, secret string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, nil)
		r.Header.Set("Authorization", "Bearer "+secret)
		w := httptest.NewRecorder()
		server.ServeHTTP(w, r)
		return w
	}
	if out := request("POST", "/session/sign-out", "wrong"); out.Code != 401 || !runner.HasSession() {
		t.Fatal("unauthorized request modified the saved session")
	}
	if out := request("POST", "/session/sign-out", capability); out.Code != 200 || !strings.Contains(out.Body.String(), "needs_login") || runner.HasSession() {
		t.Fatalf("authorized logout failed: HTTP %d", out.Code)
	}
	if out := request("POST", "/session/recheck", capability); out.Code != 200 || !strings.Contains(out.Body.String(), "needs_login") {
		t.Fatal("recheck unexpectedly restored a signed-out session")
	}
}
