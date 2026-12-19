package nativeruntime

import (
	"context"
	"os"
	"testing"
	"time"
)

// Use an unpacked runtime and disposable state only. No QEMU launch, network
// or user profile. The first iteration prepares files as in a fresh install.
func BenchmarkStartupFiles(b *testing.B) {
	manifest := os.Getenv("AMDL_STARTUP_MANIFEST")
	if manifest == "" {
		b.Skip("requires an unpacked runtime manifest")
	}
	state := b.TempDir()
	ctx := context.Background()
	var verify, inputs time.Duration
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		start := time.Now()
		bundle, err := LoadBundle(ctx, manifest)
		if err != nil {
			b.Fatal(err)
		}
		loaded := time.Now()
		lease, err := prepareState(ctx, bundle, state)
		if err != nil {
			b.Fatal(err)
		}
		err = prepareRuntimeInputs(ctx, bundle, state)
		lease.Close()
		if err != nil {
			b.Fatal(err)
		}
		done := time.Now()
		if i == 0 {
			b.ReportMetric(float64(done.Sub(start).Microseconds())/1000, "first-ms")
		} else {
			verify += loaded.Sub(start)
			inputs += done.Sub(loaded)
		}
	}
	if b.N > 1 {
		b.ReportMetric(float64(verify.Microseconds())/1000/float64(b.N-1), "verify-ms")
		b.ReportMetric(float64(inputs.Microseconds())/1000/float64(b.N-1), "inputs-ms")
	}
}
