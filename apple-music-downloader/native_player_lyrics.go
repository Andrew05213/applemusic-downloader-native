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

	"github.com/Andrew05213/applemusic_downloader/utils/lyrics"
	"github.com/gorilla/mux"
)

type playerLine struct {
	Start int64  `json:"start"` // milliseconds; -1 if the source is untimed
	Text  string `json:"text"`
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

// Keep only the visible body lines. Never return raw markup or credentials.
func playerLines(ttml string) ([]playerLine, error) {
	d := xml.NewDecoder(strings.NewReader(ttml))
	var lines []playerLine
	var text strings.Builder
	var body, paragraph bool
	start := int64(-1)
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
				paragraph = true
				start = -1
				text.Reset()
			case "br":
				if paragraph {
					text.WriteString(" ")
				}
			}
			if paragraph && start < 0 {
				for _, a := range v.Attr {
					if a.Name.Local == "begin" {
						start = playerTime(a.Value)
					}
				}
			}
		case xml.CharData:
			if paragraph {
				text.Write(v)
			}
		case xml.EndElement:
			if v.Name.Local == "body" {
				body = false
			}
			if paragraph && v.Name.Local == "p" {
				paragraph = false
				line := strings.Join(strings.Fields(text.String()), " ")
				if line != "" {
					lines = append(lines, playerLine{start, line})
				}
			}
		}
		if len(lines) > 2500 || text.Len() > 8192 {
			return nil, errors.New("lyrics_limit")
		}
	}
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
	raw, err := client.Get(ctx, p["region"], p["id"], "lyrics", "", "ttml", creds.AuthorizationToken, creds.MediaUserToken)
	if err != nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	lines, err := playerLines(raw)
	if err != nil || len(lines) == 0 {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"lines": lines})
}
