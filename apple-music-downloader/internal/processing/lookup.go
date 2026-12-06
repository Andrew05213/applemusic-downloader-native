package processing

// LookupAttempt contains only Wrapper's fixed labels and separate SDK numeric
// fields. These numeric values are not upstream HTTP status codes.
type LookupAttempt struct {
	Path              string `json:"path"`
	Outcome           string `json:"outcome"`
	Fallback          *bool  `json:"fallback"`
	PlaybackErrorCode *int32 `json:"playbackErrorCode,omitempty"`
	StoreErrorCode    *int32 `json:"storeErrorCode,omitempty"`
	StoreFailureType  *int32 `json:"storeFailureType,omitempty"`
}

type Lookup struct {
	Attempts []LookupAttempt `json:"attempts"`
}

type LookupHistory struct {
	Seen    uint64   `json:"seen"`
	Lookups []Lookup `json:"lookups"`
}

func (h LookupHistory) Valid() bool {
	if h.Lookups == nil || len(h.Lookups) != int(min(h.Seen, uint64(Limit))) {
		return false
	}
	for _, lookup := range h.Lookups {
		if !lookup.Valid() {
			return false
		}
	}
	return true
}

func (l Lookup) Valid() bool {
	if len(l.Attempts) < 1 || len(l.Attempts) > 2 {
		return false
	}
	for i, a := range l.Attempts {
		if a.Fallback == nil || *a.Fallback != (i == 1) {
			return false
		}
		switch a.Outcome {
		case "success", "sdk_no_response", "sdk_error", "authorization_denied", "no_resource", "empty_address", "sdk_exception":
		default:
			return false
		}
		switch a.Path {
		case "playback":
			if a.StoreErrorCode != nil || a.StoreFailureType != nil {
				return false
			}
		case "download":
			if a.PlaybackErrorCode != nil || a.Outcome == "authorization_denied" {
				return false
			}
		default:
			return false
		}
		if i == 1 && a.Path == l.Attempts[0].Path {
			return false
		}
	}
	return true
}
