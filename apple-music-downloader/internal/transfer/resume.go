package transfer

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var (
	ErrHTTP2Reset        = errors.New("media HTTP/2 stream reset")
	ErrResumeUnavailable = errors.New("media resume requires length and a reliable validator")
	ErrResumeRejected    = errors.New("media resume response failed validation")
	ErrResumeExhausted   = errors.New("media resume retry limit reached")

	// net/http's bundled HTTP/2 StreamError type is private. Match only the
	// transport's stream errors, never a URL, response body or arbitrary status.
	streamReset = regexp.MustCompile(`^stream error: stream ID [0-9]+; (INTERNAL_ERROR|REFUSED_STREAM|CANCEL)(; received from peer)?$`)
	strongTag   = regexp.MustCompile(`^"[!#-~\x80-\xff]*"$`)
)

const maxResumes = 5

// Strip signed request URLs from errors before they can reach the job log.
func MediaRequestError(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	var u *url.Error
	if errors.As(err, &u) {
		err = u.Err
	}
	if streamReset.MatchString(err.Error()) {
		if m := MeterFrom(ctx); m != nil {
			m.http2Resets.Add(1)
		}
		return ErrHTTP2Reset
	}
	return err
}

func interrupted(err error) bool {
	return errors.Is(err, ErrHTTP2Reset) || errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.ECONNABORTED)
}

// Use an HTTP date only when there is no ETag and the Last-Modified
// timestamp is sufficiently older than the origin's Date.
func rangeValidator(h http.Header) (string, string) {
	if tags := h.Values("ETag"); len(tags) != 0 {
		if len(tags) == 1 && strongTag.MatchString(tags[0]) {
			return "ETag", tags[0]
		}
		return "", ""
	}
	if len(h.Values("Last-Modified")) == 1 && len(h.Values("Date")) == 1 {
		modified, modErr := http.ParseTime(h.Get("Last-Modified"))
		date, dateErr := http.ParseTime(h.Get("Date"))
		if modErr == nil && dateErr == nil && date.Sub(modified) >= time.Minute {
			return "Last-Modified", h.Get("Last-Modified")
		}
	}
	return "", ""
}

type resumeReader struct {
	ctx              context.Context
	client           *http.Client
	request          *http.Request
	body             io.ReadCloser
	total, offset    int64
	field, validator string
	attempts         int
	pending          error
	meter            *Meter
}

// ResumableBody owns the initial and replacement bodies. It lives below both
// buffering and progress accounting: the caller sees one continuous byte stream.
func ResumableBody(ctx context.Context, client *http.Client, resp *http.Response) io.ReadCloser {
	r := &resumeReader{ctx: ctx, client: client, request: resp.Request, body: resp.Body,
		total: resp.ContentLength, meter: MeterFrom(ctx)}
	if identityEncoding(resp) && r.total > 0 {
		r.field, r.validator = rangeValidator(resp.Header)
	}
	return r
}

func identityEncoding(resp *http.Response) bool {
	enc := resp.Header.Values("Content-Encoding")
	return !resp.Uncompressed && (len(enc) == 0 || (len(enc) == 1 && strings.EqualFold(enc[0], "identity")))
}

func (r *resumeReader) Close() error {
	if r.body == nil {
		return nil
	}
	err := r.body.Close()
	r.body = nil
	return err
}

func (r *resumeReader) Read(p []byte) (int, error) {
	for {
		if err := r.ctx.Err(); err != nil {
			return 0, err
		}
		if r.pending != nil {
			if !interrupted(r.pending) {
				return 0, r.pending
			}
			r.pending = r.resume()
			continue
		}
		if r.body == nil {
			return 0, io.ErrClosedPipe
		}
		n, err := r.body.Read(p)
		if r.total >= 0 && int64(n) > r.total-r.offset {
			r.pending = ErrResumeRejected
			return 0, r.pending
		}
		r.offset += int64(n)
		if err == io.EOF && r.total >= 0 && r.offset < r.total {
			err = io.ErrUnexpectedEOF
		}
		if err == nil || err == io.EOF {
			return n, err
		}
		r.pending = MediaRequestError(r.ctx, err)
		// A reader can return the final bytes of a partial response together
		// with a reset. Deliver them exactly once before requesting the suffix.
		if n > 0 {
			return n, nil
		}
	}
}

func (r *resumeReader) resume() error {
	r.Close()
	if r.meter != nil {
		r.meter.resumeOffset.Store(r.offset)
	}
	if r.attempts >= maxResumes {
		return ErrResumeExhausted
	}
	if r.total < 0 || r.request == nil || (r.offset > 0 && r.validator == "") {
		return ErrResumeUnavailable
	}
	if r.offset >= r.total {
		return ErrResumeRejected
	}
	timer := time.NewTimer(200 * time.Millisecond << r.attempts)
	defer timer.Stop()
	select {
	case <-r.ctx.Done():
		return r.ctx.Err()
	case <-timer.C:
	}

	// Retry only the final GET; do not forward validators through redirects.
	req := r.request.Clone(r.ctx)
	if r.offset > 0 {
		req.Header.Set("Range", "bytes="+strconv.FormatInt(r.offset, 10)+"-")
		req.Header.Set("If-Range", r.validator)
	}
	r.attempts++
	if r.meter != nil {
		r.meter.resumeAttempts.Add(1)
		r.meter.resumeStatus.Store(0)
	}
	client := http.Client{Transport: r.client.Transport, Timeout: r.client.Timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return MediaRequestError(r.ctx, err)
	}
	if r.meter != nil {
		r.meter.resumeStatus.Store(int64(resp.StatusCode))
	}
	if !r.valid(resp) {
		resp.Body.Close()
		switch resp.StatusCode {
		case 401, 403, 404, 429, 500, 502, 503, 504:
			return fmt.Errorf("media request: HTTP %d", resp.StatusCode)
		}
		return ErrResumeRejected
	}
	r.body = resp.Body
	if r.meter != nil {
		r.meter.resumes.Add(1)
	}
	return nil
}

func (r *resumeReader) valid(resp *http.Response) bool {
	if !identityEncoding(resp) || (resp.ContentLength >= 0 && resp.ContentLength != r.total-r.offset) {
		return false
	}
	if r.offset == 0 {
		return resp.StatusCode == http.StatusOK && resp.ContentLength == r.total &&
			(r.validator == "" || resp.Header.Get(r.field) == r.validator)
	}
	want := fmt.Sprintf("bytes %d-%d/%d", r.offset, r.total-1, r.total)
	return resp.StatusCode == http.StatusPartialContent &&
		len(resp.Header.Values("Content-Range")) == 1 && resp.Header.Get("Content-Range") == want &&
		len(resp.Header.Values(r.field)) == 1 && resp.Header.Get(r.field) == r.validator
}
