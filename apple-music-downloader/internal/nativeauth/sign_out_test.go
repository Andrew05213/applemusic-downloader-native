package nativeauth

import (
	"context"
	"errors"
	"testing"
)

type signOutRunner struct {
	fakeRunner
	clear func() error
}

func (r *signOutRunner) ClearSession(context.Context) error { return r.clear() }

func TestSignOutClearsSessionAndPreventsRestore(t *testing.T) {
	ctx := context.Background()
	runner := &signOutRunner{fakeRunner: fakeRunner{has: true}}
	runner.clear = func() error { runner.has = false; return nil }
	m := New(runner, verified)
	defer m.Close()
	if err := m.Restore(ctx); err != nil || m.Snapshot().State != "authenticated" {
		t.Fatal("fixture did not authenticate")
	}
	if err := m.SignOut(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Ensure(ctx); !errors.Is(err, ErrAuthRequired) {
		t.Fatalf("credentials still available: %v", err)
	}
	if err := m.Restore(ctx); err != nil || m.Snapshot().State != "needs_login" {
		t.Fatal("cleared session restored")
	}
}

func TestSignOutFailureDoesNotAdvertiseSuccessOrAutoRestore(t *testing.T) {
	ctx := context.Background()
	runner := &signOutRunner{fakeRunner: fakeRunner{has: true}, clear: func() error { return ErrUnverified }}
	m := New(runner, verified)
	defer m.Close()
	if err := m.SignOut(ctx); !errors.Is(err, ErrUnverified) {
		t.Fatalf("expected clear failure: %v", err)
	}
	if state := m.Refresh(ctx); state.State != "unverified" || state.Code != signOutFailedCode {
		t.Fatalf("unexpected state after failure: %+v", state)
	}
	if _, err := m.Ensure(ctx); !errors.Is(err, ErrUnverified) || m.Snapshot().State != "unverified" {
		t.Fatalf("failed logout automatically restored the saved session: %v", err)
	}
}
