package main

import (
	"context"
	"encoding/xml"
	"errors"
	"io"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/Andrew05213/applemusic_downloader/utils/lyrics"
	"github.com/gorilla/mux"
)

type playerWord struct {
	Start int64  `json:"start"`
	End   int64  `json:"end"`
	Text  string `json:"text"`
}

type playerLine struct {
	Start int64        `json:"start"` // milliseconds; -1 if the source is untimed
	End   int64        `json:"end,omitempty"`
	Text  string       `json:"text"`
	Words []playerWord `json:"words,omitempty"`
}

func playerTime(value string) int64 {
	value = strings.TrimSpace(value)
	scale := 1000.0
	if strings.HasSuffix(value, "ms") {
		scale = 1
		value = strings.TrimSuffix(value, "ms")
	} else {
		value = strings.TrimSuffix(value, "s")
	}
	parts := strings.Split(value, ":")
	if len(parts) > 3 {
		return -1
	}
	total := 0.0
	for i, part := range parts {
		n, err := strconv.ParseFloat(part, 64)
		if err != nil || math.IsNaN(n) || n < 0 || n > 86400000 || (i > 0 && n >= 60) {
			return -1
		}
		total = total*60 + n
	}
	if total*scale > 86400000 {
		return -1
	}
	return int64(math.Round(total * scale))
}

func playerRange(attrs []xml.Attr) (int64, int64) {
	start, end := int64(-1), int64(-1)
	for _, a := range attrs {
		switch a.Name.Local {
		case "begin":
			start = playerTime(a.Value)
		case "end":
			end = playerTime(a.Value)
		}
	}
	return start, end
}

// Keep whitespace between words and untimed punctuation without manufacturing
// timestamps. Invalid or overlapping syllables degrade to line sync.
func playerLines(ttml string) ([]playerLine, error) {
	d := xml.NewDecoder(strings.NewReader(ttml))
	var lines []playerLine
	var text strings.Builder
	var line *playerLine
	var spans []playerWord
	var body, space bool
	var units int
	limit := errors.New("lyrics_limit")
	for {
		t, err := d.Token()
		if err == io.EOF {
			return lines, nil
		}
		if err != nil {
			return nil, err
		}
		switch v := t.(type) {
		case xml.StartElement:
			switch v.Name.Local {
			case "body":
				body = true
			case "p":
				if !body {
					continue
				}
				if line != nil {
					return nil, errors.New("lyrics_nested_line")
				}
				start, end := playerRange(v.Attr)
				line = &playerLine{Start: start, End: end}
				spans = nil
				text.Reset()
				space = false
			case "br":
				space = true
			case "span":
				if line == nil {
					continue
				}
				if len(spans) >= 32 {
					return nil, limit
				}
				start, end := playerRange(v.Attr)
				if start < 0 && len(spans) > 0 {
					spans = append(spans, spans[len(spans)-1])
				} else {
					spans = append(spans, playerWord{Start: start, End: end})
				}
			}
		case xml.CharData:
			if line == nil {
				continue
			}
			word := playerWord{Start: -1, End: -1}
			if len(spans) > 0 {
				word = spans[len(spans)-1]
			}
			n := line.Words
			if len(n) == 0 || n[len(n)-1].Start != word.Start || n[len(n)-1].End != word.End {
				if len(n) >= 512 {
					return nil, limit
				}
				line.Words = append(n, word)
			}
			w := &line.Words[len(line.Words)-1]
			var part strings.Builder
			for _, r := range string(v) {
				if unicode.IsSpace(r) {
					space = text.Len()+part.Len() > 0
					continue
				}
				if space {
					part.WriteByte(' ')
					space = false
				}
				part.WriteRune(r)
			}
			text.WriteString(part.String())
			if text.Len() > 8192 {
				return nil, limit
			}
			w.Text += part.String()
		case xml.EndElement:
			switch v.Name.Local {
			case "body":
				body = false
			case "span":
				if len(spans) > 0 {
					spans = spans[:len(spans)-1]
				}
			case "p":
				if line == nil {
					continue
				}
				line.Text = text.String()
				if line.Text != "" {
					line.normalizeWords()
					units += len(line.Words)
					if units > 16000 || len(lines) >= 2500 {
						return nil, limit
					}
					lines = append(lines, *line)
				}
				line = nil
			}
		}
	}
}

func (l *playerLine) normalizeWords() {
	valid := true
	last := int64(-1)
	parts := l.Words[:0]
	for _, w := range l.Words {
		if w.Text == "" {
			continue
		}
		if w.Start >= 0 {
			if l.Start < 0 {
				l.Start = w.Start
			}
			if w.Start < last || w.Start < l.Start || w.End <= w.Start || (l.End > l.Start && w.End > l.End) {
				valid = false
			}
			last = w.End
		}
		parts = append(parts, w)
	}
	l.Words = nil
	if valid && last >= 0 {
		l.Words = parts
		if l.End <= l.Start {
			l.End = last
		}
	}
	if l.End <= l.Start || l.Start < 0 {
		l.End = 0
	}
}

func fetchPlayerLines(ctx context.Context, fetch func(context.Context, string) (string, error)) []playerLine {
	// Keep the ordinary lyrics request within the original overall deadline.
	first, cancel := context.WithTimeout(ctx, 4*time.Second)
	raw, err := fetch(first, "syllable-lyrics")
	cancel()
	if ctx.Err() != nil {
		return nil
	}
	if err == nil {
		if rows, e := playerLines(raw); e == nil && len(rows) > 0 {
			return rows
		}
	} else {
		var status *lyrics.HTTPStatusError
		if errors.As(err, &status) && (status.StatusCode == 401 || status.StatusCode == 403 || status.StatusCode == 429) {
			return nil
		}
	}
	raw, err = fetch(ctx, "lyrics")
	if err != nil {
		return nil
	}
	rows, _ := playerLines(raw)
	return rows
}

func (n *nativeDesktop) playerLyrics(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if n.isolated || r.URL.RawQuery != "" || !n.control.Snapshot().SessionVerified {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	creds, err := n.credentials(ctx)
	if err != nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	p := mux.Vars(r)
	client := lyrics.NewClient(legacyNetworkHTTPClient)
	client.MaxResponseBytes = 2 << 20
	lines := fetchPlayerLines(ctx, func(request context.Context, kind string) (string, error) {
		return client.Get(request, p["region"], p["id"], kind, "", "ttml", creds.AuthorizationToken, creds.MediaUserToken)
	})
	if len(lines) == 0 {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"lines": lines})
}
