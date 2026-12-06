package guestagent

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Andrew05213/applemusic_downloader/internal/nativeauth"
)

const sampleGroup = "requests=1 bytes=128 completed_bytes=128 wait_ns=12 create_ns=3 copy_ns=1 sdk_ns=11 held_ns=18 bytes_per_second=222"
const sampleLine = "2026-11-23 01:02:03.456 [INFO ] native_stream_summary end=close first={" + sampleGroup + "} reuse={" + sampleGroup + "}"
const lookupPrefix = "2026-11-23 01:02:03.456 [WARN ] m3u8_lookup "
const lookupFailure = `[{"path":"playback","outcome":"empty_address","fallback":false},{"path":"download","outcome":"sdk_error","fallback":true,"storeErrorCode":-5000,"storeFailureType":7}]`

func TestMediaLookupStrictFramingAndIndependentBound(t *testing.T) {
	h := new(ProcessingHistory)
	w := &summaryWriter{history: h}
	line := lookupPrefix + lookupFailure
	for _, bad := range []string{
		"UNRELATED " + line, line + " PRIVATE", line + " []", line[:len(line)-1],
		strings.Replace(line, `"fallback":false`, `"fallback":true`, 1),
		strings.Replace(line, `,"fallback":false`, "", 1),
		strings.Replace(line, `"storeFailureType":7`, `"storeFailureType":"PRIVATE"`, 1),
		strings.Replace(line, `"storeFailureType":7`, `"storeFailureType":2147483648`, 1),
		strings.Replace(line, `"storeErrorCode":-5000`, `"playbackErrorCode":403`, 1),
		strings.Replace(line, `"storeErrorCode":-5000`, `"address":"PRIVATE"`, 1),
		strings.Replace(line, `"empty_address"`, `"PRIVATE"`, 1),
		strings.Replace(line, `"download"`, `"playback"`, 1),
		lookupPrefix + strings.Repeat(" ", 1600) + lookupFailure,
	} {
		w.Write([]byte(bad + "\n"))
	}
	if l := h.Snapshot().MediaLookups; l == nil || l.Seen != 0 || !l.Valid() {
		t.Fatal("invalid line entered the lookup history", l)
	}
	w.Write([]byte(sampleLine + "\n"))
	w.Write([]byte(lookupPrefix + `[{"path":"playback","outcome":"authorization_denied","fallback":false,"playbackErrorCode":403}]` + "\n"))
	for i := 0; i < 63; i++ {
		w.Write([]byte(line[:37]))
		w.Write([]byte(line[37:] + "\n"))
	}
	w.Write([]byte(strings.Replace(lookupPrefix, "[WARN ]", "[INFO ]", 1) + `[{"path":"download","outcome":"empty_address","fallback":false},{"path":"playback","outcome":"success","fallback":true}]` + "\n"))
	s := h.Snapshot()
	if s.Seen != 1 || len(s.Streams) != 1 || s.Streams[0].Reuse.SDK != 11 {
		t.Fatal("lookup flood affected stream summaries")
	}
	l := s.MediaLookups
	if l == nil || !l.Valid() || l.Seen != 65 || len(l.Lookups) != 64 {
		t.Fatal("invalid bounded history")
	}
	first := l.Lookups[0].Attempts
	last := l.Lookups[63].Attempts
	if len(first) != 2 || first[0].Outcome != "empty_address" || first[1].StoreErrorCode == nil || *first[1].StoreErrorCode != -5000 ||
		first[1].StoreFailureType == nil || *first[1].StoreFailureType != 7 || last[0].Path != "download" || last[1].Outcome != "success" {
		t.Fatal("lost ordering, lookup paths, or numeric evidence")
	}
}

func TestProcessingStrictFramingAndBound(t *testing.T) {
	h := new(ProcessingHistory)
	w := &summaryWriter{history: h}
	for _, line := range []string{"PRIVATE " + sampleLine, sampleLine + " PRIVATE", strings.Replace(sampleLine, "sdk_ns=11", "sdk_ns=-1", 1), strings.Replace(sampleLine, "wait_ns=12", "wait_ns=9007199254740992", 1), "PRIVATE\n" + strings.Repeat("z", 1600) + sampleLine} {
		w.Write([]byte(line + "\n"))
	}
	if h.Snapshot().Seen != 0 {
		t.Fatal("retained malformed line")
	}
	for i := 0; i < 65; i++ {
		w.Write([]byte(sampleLine[:37]))
		w.Write([]byte(sampleLine[37:] + "\n"))
	}
	last := strings.Replace(sampleLine, "end=close", "end=idle", 1)
	w.Write([]byte(last + "\n"))
	s := h.Snapshot()
	if s.Seen != 66 || len(s.Streams) != 64 || s.Streams[63].End != "idle" || s.Streams[0].Reuse.SDK != 11 {
		t.Fatal("invalid history", s.Seen)
	}
}
func TestProcessingRouteIsPrivateAndPassive(t *testing.T) {
	m := nativeauth.New(emptyRunner{}, nil)
	defer m.Close()
	cap := strings.Repeat("a", 64)
	srv, err := NewServer(context.Background(), cap, m, nil, func() {})
	if err != nil {
		t.Fatal(err)
	}
	srv.Processing = new(ProcessingHistory)
	srv.Processing.accept([]byte(lookupPrefix + lookupFailure))
	for _, authenticated := range []bool{false, true} {
		r := httptest.NewRequest("GET", "/diagnostics/processing", nil)
		if authenticated {
			r.Header.Set("Authorization", "Bearer "+cap)
		}
		w := httptest.NewRecorder()
		srv.ServeHTTP(w, r)
		if !authenticated && (w.Code != 401 || strings.Contains(w.Body.String(), "mediaLookups")) ||
			authenticated && (w.Code != 200 || !strings.Contains(w.Body.String(), `"streams":[]`) ||
				!strings.Contains(w.Body.String(), `"storeErrorCode":-5000`)) {
			t.Fatal(w.Code, w.Body.String())
		}
	}
}

func TestProcessingBatchCountersAndLegacyCompatibility(t *testing.T) {
	h := new(ProcessingHistory)
	group := strings.Replace(sampleGroup, "completed_bytes=128", "completed_bytes=128 sdk_calls=1", 1)
	line := "2026-11-23 01:02:03.456 [INFO ] native_stream_summary end=close transport_requests=1 first={" + group + "} reuse={" + group + "}"
	h.accept([]byte(sampleLine))
	h.accept([]byte(line))
	h.accept([]byte(strings.Replace(line, " sdk_calls=1", "", 1)))
	h.accept([]byte(strings.Replace(line, "transport_requests=1", "transport_requests=SENTINEL", 1)))
	s := h.Snapshot()
	if s.Seen != 2 || s.Streams[0].TransportRequests != 0 || s.Streams[1].TransportRequests != 1 || s.Streams[1].First.SDKCalls != 1 || s.Streams[1].Reuse.Rate != 222 {
		t.Fatal("lost v1 or legacy counters", s)
	}
}
