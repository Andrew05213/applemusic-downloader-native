package transfer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestHTTP2ResetResumesWithoutDuplicateBytes(t *testing.T) {
	data := bytes.Repeat([]byte("0123456789abcdef"), 1<<16)
	const tag = `"SENTINEL"`
	var calls atomic.Int32
	s := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		n := int(calls.Add(1))
		if req.ProtoMajor != 2 || req.Header.Get("Accept-Encoding") != "identity" {
			t.Error("expected identity HTTP/2")
		}
		if n > 3 {
			t.Error("too many GETs")
			w.WriteHeader(500)
			return
		}
		offsets := []int{0, 200013, 780007, len(data)}
		start, end := offsets[n-1], offsets[n]
		w.Header().Set("ETag", tag)
		w.Header().Set("Content-Length", fmt.Sprint(len(data)-start))
		if n > 1 {
			if req.Header.Get("Range") != fmt.Sprintf("bytes=%d-", start) || req.Header.Get("If-Range") != tag {
				t.Error("wrong resume offset or validator")
			}
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, len(data)-1, len(data)))
			w.WriteHeader(206)
		}
		if _, err := w.Write(data[start:end]); err != nil {
			t.Error(err)
		}
		if n < 3 {
			w.(http.Flusher).Flush()
			panic(http.ErrAbortHandler)
		}
	}))
	s.EnableHTTP2 = true
	s.StartTLS()
	defer s.Close()
	var last Snapshot
	ctx, stop := Start(context.Background(), func(v Snapshot) { last = v })
	defer stop()
	ctx, finish := BeginItem(ctx, "fixture")
	defer finish()
	ctx, m := WithMeter(ctx)
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, s.URL+"/opaque?sig=SENTINEL", nil)
	req.Header.Set("Accept-Encoding", "identity")
	resp, err := s.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body := ResumableBody(ctx, s.Client(), resp)
	defer body.Close()
	tracked, done := Track(ctx, body)
	defer done()
	got, err := io.ReadAll(tracked)
	if err != nil || !bytes.Equal(got, data) || calls.Load() != 3 {
		t.Fatalf("bytes=%d attempts=%d err=%v", len(got), calls.Load(), err)
	}
	stop()
	if len(last.Items) != 1 || last.Items[0].Bytes != int64(len(data)) {
		t.Fatalf("progress: %+v", last)
	}
	v := m.Snapshot()
	if v == nil || v.HTTP2Resets != 2 || v.ResumeAttempts != 2 || v.Resumes != 2 || v.ResumeOffset != 780007 || v.ResumeStatus != 206 {
		t.Fatalf("timing: %+v", v)
	}
	if out, _ := json.Marshal(v); bytes.Contains(out, []byte("SENTINEL")) {
		t.Fatal("private metadata in timing")
	}
}

type partialReader struct{ closed bool }

func (r *partialReader) Read(p []byte) (int, error) { return copy(p, "abc"), io.ErrUnexpectedEOF }
func (r *partialReader) Close() error               { r.closed = true; return nil }

func TestResumeValidatesReplacementBeforeAppending(t *testing.T) {
	for _, kind := range []string{"ok", "date", "ignored", "wrong start", "wrong total", "wrong end", "different", "missing", "compressed", "short length", "redirect", "416", "403"} {
		t.Run(kind, func(t *testing.T) {
			var calls atomic.Int32
			const date = "Wed, 01 Jan 2020 00:00:00 GMT"
			field, validator := "ETag", `"original"`
			if kind == "date" {
				field, validator = "Last-Modified", date
			}
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.Header.Get("Range") != "bytes=3-" || r.Header.Get("If-Range") != validator {
					t.Error("wrong conditional request")
				}
				h := w.Header()
				h.Set(field, validator)
				h.Set("Content-Range", "bytes 3-5/6")
				status := 206
				switch kind {
				case "ignored":
					status = 200
				case "wrong start":
					h.Set("Content-Range", "bytes 2-5/6")
				case "wrong total":
					h.Set("Content-Range", "bytes 3-5/7")
				case "wrong end":
					h.Set("Content-Range", "bytes 3-4/6")
				case "different":
					h.Set(field, `"SENTINEL"`)
				case "missing":
					h.Del(field)
				case "compressed":
					h.Set("Content-Encoding", "gzip")
				case "short length":
					h.Set("Content-Length", "2")
				case "redirect":
					h.Set("Location", "/SENTINEL")
					status = 302
				case "416":
					status = 416
				case "403":
					status = 403
				}
				w.WriteHeader(status)
				io.WriteString(w, "def")
			}))
			defer s.Close()
			req, _ := http.NewRequest(http.MethodGet, s.URL, nil)
			initial := &partialReader{}
			h := make(http.Header)
			h.Set(field, validator)
			h.Set("Date", "Wed, 01 Jan 2020 00:02:00 GMT")
			body := ResumableBody(context.Background(), s.Client(), &http.Response{Request: req, Body: initial, Header: h, ContentLength: 6})
			defer body.Close()
			got, err := io.ReadAll(body)
			if !initial.closed || calls.Load() != 1 {
				t.Fatalf("closed=%t calls=%d", initial.closed, calls.Load())
			}
			switch kind {
			case "ok", "date":
				if err != nil || string(got) != "abcdef" {
					t.Fatalf("got %q %v", got, err)
				}
			case "403":
				if string(got) != "abc" || err == nil || err.Error() != "media request: HTTP 403" {
					t.Fatalf("got %q %v", got, err)
				}
			default:
				if string(got) != "abc" || !errors.Is(err, ErrResumeRejected) || strings.Contains(err.Error(), "SENTINEL") {
					t.Fatalf("got %q %v", got, err)
				}
			}
		})
	}
}

func TestResumeStopsWithoutValidatorOrOnCancellation(t *testing.T) {
	for _, kind := range []string{"unknown length", "missing", "weak", "recent", "exhausted", "cancel"} {
		t.Run(kind, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			h := make(http.Header)
			h.Set("ETag", `"tag"`)
			total := int64(6)
			want := ErrResumeUnavailable
			switch kind {
			case "unknown length":
				total = -1
			case "missing":
				h.Del("ETag")
			case "weak":
				h.Set("ETag", `W/"tag"`)
			case "recent":
				h.Del("ETag")
				h.Set("Date", "Wed, 01 Jan 2020 00:00:10 GMT")
				h.Set("Last-Modified", "Wed, 01 Jan 2020 00:00:00 GMT")
			case "exhausted":
				want = ErrResumeExhausted
			case "cancel":
				want = context.Canceled
			}
			req, _ := http.NewRequest(http.MethodGet, "http://127.0.0.1:1", nil)
			body := ResumableBody(ctx, http.DefaultClient, &http.Response{Body: &partialReader{}, Request: req, ContentLength: total, Header: h})
			defer body.Close()
			if kind == "exhausted" {
				body.(*resumeReader).attempts = maxResumes
			}
			if kind == "cancel" {
				defer time.AfterFunc(20*time.Millisecond, cancel).Stop()
			}
			got, err := io.ReadAll(body)
			if !errors.Is(err, want) || string(got) != "abc" {
				t.Fatalf("got %q %v", got, err)
			}
		})
	}
}
