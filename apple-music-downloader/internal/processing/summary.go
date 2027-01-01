// Package processing defines the anonymous, bounded summary returned on explicit diagnostic export.
package processing

const Limit = 64

type Totals struct {
	Requests  uint64 `json:"requests"`
	Bytes     uint64 `json:"bytes"`
	Completed uint64 `json:"completed_bytes"`
	SDKCalls  uint64 `json:"sdk_calls,omitempty"`
	Wait      uint64 `json:"wait_ns"`
	Create    uint64 `json:"create_ns"`
	Copy      uint64 `json:"copy_ns"`
	SDK       uint64 `json:"sdk_ns"`
	Held      uint64 `json:"held_ns"`
	Rate      uint64 `json:"bytes_per_second"`
}
type Summary struct {
	End               string `json:"end"`
	TransportRequests uint64 `json:"transport_requests,omitempty"`
	First             Totals `json:"first"`
	Reuse             Totals `json:"reuse"`
}
type Snapshot struct {
	Lookups [][]LookupAttempt `json:"lookups,omitempty"`
	Seen    uint64            `json:"seen"`
	Streams []Summary         `json:"streams"`
}

// Only anonymous outcome enums and numeric SDK codes cross the guest boundary.
type LookupAttempt struct {
	Path              string `json:"path"`
	Outcome           string `json:"outcome"`
	Fallback          bool   `json:"fallback"`
	PlaybackErrorCode *int32 `json:"playbackErrorCode,omitempty"`
	StoreErrorCode    *int32 `json:"storeErrorCode,omitempty"`
	StoreFailureType  *int32 `json:"storeFailureType,omitempty"`
}

func ValidLookup(attempts []LookupAttempt) bool {
	if len(attempts) < 1 || len(attempts) > 2 {
		return false
	}
	for i, a := range attempts {
		if a.Fallback != (i == 1) || (i == 1 && a.Path == attempts[0].Path) {
			return false
		}
		if a.Path != "playback" && a.Path != "download" {
			return false
		}
		switch a.Outcome {
		case "success", "sdk_no_response", "sdk_error", "authorization_denied", "no_resource", "empty_address", "sdk_exception":
		default:
			return false
		}
	}
	return true
}
