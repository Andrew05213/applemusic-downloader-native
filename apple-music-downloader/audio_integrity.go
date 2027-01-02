package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// audioIntegrityDiagnostic is a deliberately small, credential-free summary
// of one failed integrity check. It never contains paths, codec payloads or
// subprocess output.
type audioIntegrityDiagnostic struct {
	Codec              string `json:"codec"`
	SampleRate         int    `json:"sampleRate"`
	BitDepth           int    `json:"bitDepth"`
	Channels           int    `json:"channels"`
	ExpectedSamples    int64  `json:"expectedSamples"`
	DecodedSamples     int64  `json:"decodedSamples"`
	InvalidFrameCount  int    `json:"invalidFrameCount"`
	FirstInvalidFrame  int    `json:"firstInvalidFrame"`
	FirstInvalidTimeMs int64  `json:"firstInvalidTimeMs"`
	ValidationStage    string `json:"validationStage"`
	ValidationError    string `json:"validationError"`
}

type audioIntegrityError struct {
	diagnostic audioIntegrityDiagnostic
}

func (e *audioIntegrityError) Error() string {
	if e == nil {
		return "audio integrity validation failed"
	}
	return "audio integrity validation failed: " + e.diagnostic.ValidationError
}

func newAudioIntegrityError(d audioIntegrityDiagnostic) error {
	if d.ValidationStage == "" {
		d.ValidationStage = "publish"
	}
	if d.ValidationError == "" {
		d.ValidationError = "integrity_failed"
	}
	return &audioIntegrityError{diagnostic: *sanitizeAudioIntegrity(&d)}
}

func withAudioIntegrityStage(err error, stage string) error {
	var integrity *audioIntegrityError
	if !errors.As(err, &integrity) || integrity == nil {
		return err
	}
	copy := *integrity
	copy.diagnostic.ValidationStage = stage
	return &copy
}

func audioIntegrityDiagnosticFrom(err error) *audioIntegrityDiagnostic {
	var integrity *audioIntegrityError
	if !errors.As(err, &integrity) || integrity == nil {
		return nil
	}
	copy := integrity.diagnostic
	return sanitizeAudioIntegrity(&copy)
}

var audioIntegrityStages = map[string]bool{
	"": true, "download": true, "publish": true, "existing_file": true,
	"conversion_source": true, "conversion_output": true,
}

var audioIntegrityCodes = map[string]bool{
	"": true, "integrity_failed": true, "probe_failed": true, "unsupported_codec": true,
	"metadata_mismatch": true, "alac_decode_failed": true, "flac_decode_failed": true,
	"decoded_sample_count_mismatch": true, "invalid_timestamps": true,
	"truncated_audio": true, "sample_timeline_mismatch": true,
	"sample_table_mismatch": true, "pcm_mismatch": true,
}

func sanitizeAudioIntegrity(in *audioIntegrityDiagnostic) *audioIntegrityDiagnostic {
	if in == nil {
		return nil
	}
	out := &audioIntegrityDiagnostic{
		SampleRate: in.SampleRate, BitDepth: in.BitDepth, Channels: in.Channels,
		ExpectedSamples: in.ExpectedSamples, DecodedSamples: in.DecodedSamples,
		InvalidFrameCount: in.InvalidFrameCount, FirstInvalidFrame: in.FirstInvalidFrame,
		FirstInvalidTimeMs: in.FirstInvalidTimeMs, ValidationStage: in.ValidationStage,
		ValidationError: in.ValidationError,
	}
	switch strings.ToLower(strings.TrimSpace(in.Codec)) {
	case "alac", "flac":
		out.Codec = strings.ToLower(strings.TrimSpace(in.Codec))
	}
	if out.SampleRate < 0 || out.SampleRate > 1_536_000 {
		out.SampleRate = 0
	}
	if out.BitDepth < 0 || out.BitDepth > 64 {
		out.BitDepth = 0
	}
	if out.Channels < 0 || out.Channels > 64 {
		out.Channels = 0
	}
	if out.ExpectedSamples < 0 {
		out.ExpectedSamples = 0
	}
	if out.DecodedSamples < 0 {
		out.DecodedSamples = 0
	}
	if out.InvalidFrameCount < 0 || out.InvalidFrameCount > 1_000_000_000 {
		out.InvalidFrameCount = 0
	}
	if out.FirstInvalidFrame < 0 || out.FirstInvalidFrame > 1_000_000_000 {
		out.FirstInvalidFrame = 0
	}
	if out.FirstInvalidTimeMs < 0 || out.FirstInvalidTimeMs > 7*24*60*60*1000 {
		out.FirstInvalidTimeMs = 0
	}
	if !audioIntegrityStages[out.ValidationStage] {
		out.ValidationStage = ""
	}
	if !audioIntegrityCodes[out.ValidationError] {
		out.ValidationError = "integrity_failed"
	}
	return out
}

func formatAudioIntegrityMessage(d audioIntegrityDiagnostic) string {
	const prefix = "音频完整性校验失败"
	if d.InvalidFrameCount > 0 && d.FirstInvalidFrame > 0 {
		seconds := d.FirstInvalidTimeMs / 1000
		if seconds < 0 {
			seconds = 0
		}
		return fmt.Sprintf("%s，%02d:%02d 附近存在异常音频帧。", prefix, seconds/60, seconds%60)
	}
	if d.InvalidFrameCount > 0 {
		return prefix + "，存在异常音频帧。"
	}
	return prefix + "，音频无法完整解码。"
}

type boundedAudioBuffer struct {
	buf   bytes.Buffer
	limit int
}

func (b *boundedAudioBuffer) Write(p []byte) (int, error) {
	if b.buf.Len() < b.limit {
		remaining := b.limit - b.buf.Len()
		if remaining > len(p) {
			remaining = len(p)
		}
		_, _ = b.buf.Write(p[:remaining])
	}
	return len(p), nil
}

func audioDecoderReportedError(output, codec string) bool {
	if output == "" || codec == "" {
		return false
	}
	for _, line := range strings.Split(output, "\n") {
		if strings.Contains(line, "["+codec+" @") || strings.Contains(line, "/"+codec+" @") {
			return true
		}
	}
	return false
}

type ffprobeInt struct {
	set   bool
	value int64
}

func (n *ffprobeInt) UnmarshalJSON(data []byte) error {
	n.set, n.value = false, 0
	text := strings.TrimSpace(string(data))
	if text == "null" || text == "N/A" || text == "\"N/A\"" || text == "" {
		return nil
	}
	if len(text) >= 2 && text[0] == '"' && text[len(text)-1] == '"' {
		text = text[1 : len(text)-1]
	}
	value, err := strconv.ParseInt(text, 10, 64)
	if err != nil {
		return nil
	}
	n.set, n.value = true, value
	return nil
}

type ffprobeSideData struct {
	Type           string     `json:"side_data_type"`
	SkipSamples    ffprobeInt `json:"skip_samples"`
	DiscardPadding ffprobeInt `json:"discard_padding"`
}

type ffprobeItem struct {
	Type         string            `json:"type"`
	PTS          ffprobeInt        `json:"pts"`
	DTS          ffprobeInt        `json:"dts"`
	Duration     ffprobeInt        `json:"duration"`
	Pos          ffprobeInt        `json:"pos"`
	Size         ffprobeInt        `json:"size"`
	NBSamples    ffprobeInt        `json:"nb_samples"`
	PktPos       ffprobeInt        `json:"pkt_pos"`
	PktSize      ffprobeInt        `json:"pkt_size"`
	BestEffortTS ffprobeInt        `json:"best_effort_timestamp"`
	SideData     []ffprobeSideData `json:"side_data_list"`
}

type ffprobeStream struct {
	CodecName        string     `json:"codec_name"`
	SampleRate       string     `json:"sample_rate"`
	Channels         int        `json:"channels"`
	BitsPerRawSample string     `json:"bits_per_raw_sample"`
	BitsPerSample    int        `json:"bits_per_sample"`
	TimeBase         string     `json:"time_base"`
	DurationTS       ffprobeInt `json:"duration_ts"`
	StartPTS         ffprobeInt `json:"start_pts"`
}

type audioInspectionExpectation struct {
	stage                string
	codec                string
	sampleRate           int
	bitDepth             int
	channels             int
	declaredMediaSamples int64
	declaredSampleCount  int
	mdatSpans            []tagSpan
	decode               bool
}

type audioInspectionResult struct {
	expectedSamples int64
	decodedSamples  int64
	fullSamples     int64
	codec           string
	sampleRate      int
	bitDepth        int
	channels        int
}

type inspectedAudioPacket struct {
	index         int
	pts, dts      int64
	duration      int64
	skip, discard int64
	effective     int64
	pos, size     int64
	validTimes    bool
	validRange    bool
	seen          bool
	bad           bool
	frameBad      bool
	timelineBad   bool
	offsetBad     bool
}

type audioInspectionState struct {
	packets        []*inspectedAudioPacket
	byPos          map[int64]int
	decodedSamples int64
	extraFrameBad  int
}

func (s *audioInspectionState) markBad(p *inspectedAudioPacket, frame, timeline, offset bool) {
	p.bad = true
	p.frameBad = p.frameBad || frame
	p.timelineBad = p.timelineBad || timeline
	p.offsetBad = p.offsetBad || offset
}

func (s *audioInspectionState) addPacket(item ffprobeItem) {
	p := &inspectedAudioPacket{index: len(s.packets) + 1}
	if item.PTS.set && item.DTS.set && item.Duration.set && item.Duration.value > 0 {
		p.pts, p.dts, p.duration = item.PTS.value, item.DTS.value, item.Duration.value
		p.validTimes = true
		if p.pts != p.dts {
			s.markBad(p, false, true, false)
		}
		if n := len(s.packets); n > 0 {
			prev := s.packets[n-1]
			if prev.validTimes && (p.dts < prev.dts || uint64(p.dts)-uint64(prev.dts) != uint64(prev.duration)) {
				s.markBad(p, false, true, false)
			}
		}
	} else {
		s.markBad(p, false, true, false)
	}
	if item.Pos.set && item.Size.set && item.Pos.value >= 0 && item.Size.value > 0 {
		p.pos, p.size, p.validRange = item.Pos.value, item.Size.value, true
	} else {
		s.markBad(p, false, false, true)
	}
	if p.validTimes {
		for _, side := range item.SideData {
			if side.Type != "Skip Samples" {
				continue
			}
			if side.SkipSamples.set {
				if side.SkipSamples.value < 0 || side.SkipSamples.value > p.duration-p.skip {
					s.markBad(p, true, false, false)
				} else {
					p.skip += side.SkipSamples.value
				}
			}
			if side.DiscardPadding.set {
				if side.DiscardPadding.value < 0 || side.DiscardPadding.value > p.duration-p.skip-p.discard {
					s.markBad(p, true, false, false)
				} else {
					p.discard += side.DiscardPadding.value
				}
			}
		}
		p.effective = p.duration - p.skip - p.discard
		if p.effective < 0 {
			p.effective = 0
			s.markBad(p, true, false, false)
		}
	}
	s.packets = append(s.packets, p)
	if p.validRange {
		if _, exists := s.byPos[p.pos]; exists {
			s.markBad(p, false, false, true)
			if previous := s.packets[s.byPos[p.pos]]; previous != nil {
				s.markBad(previous, false, false, true)
			}
		} else {
			s.byPos[p.pos] = p.index - 1
		}
	}
}

func (s *audioInspectionState) addFrame(item ffprobeItem) {
	if !item.PktPos.set {
		s.extraFrameBad++
		return
	}
	idx, ok := s.byPos[item.PktPos.value]
	if !ok {
		s.extraFrameBad++
		return
	}
	p := s.packets[idx]
	if p.seen {
		s.extraFrameBad++
		s.markBad(p, true, false, false)
		return
	}
	p.seen = true
	if !item.NBSamples.set || item.NBSamples.value < 0 {
		s.markBad(p, true, false, false)
	} else {
		s.decodedSamples += item.NBSamples.value
		if !p.validTimes || item.NBSamples.value != p.effective {
			s.markBad(p, true, false, false)
		}
	}
	frameTS, present := item.PTS, item.PTS.set
	if !present {
		frameTS, present = item.BestEffortTS, item.BestEffortTS.set
	}
	if !present || !p.validTimes || frameTS.value != p.pts+p.skip {
		s.markBad(p, true, false, false)
	}
}

func (s *audioInspectionState) addItem(item ffprobeItem) {
	switch item.Type {
	case "packet":
		s.addPacket(item)
	case "frame":
		s.addFrame(item)
	}
}

func decodeFFprobeObject(dec *json.Decoder, streams *[]ffprobeStream, items func(ffprobeItem)) error {
	token, err := dec.Token()
	if err != nil {
		return err
	}
	if delim, ok := token.(json.Delim); !ok || delim != '{' {
		return errors.New("unexpected ffprobe JSON root")
	}
	for dec.More() {
		keyToken, err := dec.Token()
		if err != nil {
			return err
		}
		key, ok := keyToken.(string)
		if !ok {
			return errors.New("unexpected ffprobe JSON key")
		}
		switch key {
		case "streams":
			if err := dec.Decode(streams); err != nil {
				return err
			}
		case "packets", "frames", "packets_and_frames":
			open, err := dec.Token()
			if err != nil {
				return err
			}
			if delim, ok := open.(json.Delim); !ok || delim != '[' {
				return errors.New("unexpected ffprobe array")
			}
			for dec.More() {
				var item ffprobeItem
				if err := dec.Decode(&item); err != nil {
					return err
				}
				items(item)
			}
			closeToken, err := dec.Token()
			if err != nil {
				return err
			}
			if delim, ok := closeToken.(json.Delim); !ok || delim != ']' {
				return errors.New("unterminated ffprobe array")
			}
		default:
			var discard json.RawMessage
			if err := dec.Decode(&discard); err != nil {
				return err
			}
		}
	}
	closeToken, err := dec.Token()
	if err != nil {
		return err
	}
	if delim, ok := closeToken.(json.Delim); !ok || delim != '}' {
		return errors.New("unterminated ffprobe JSON root")
	}
	return nil
}

func parseTimeBase(value string) (int, int, bool) {
	numerator, denominator, found := strings.Cut(value, "/")
	if !found {
		return 0, 0, false
	}
	a, errA := strconv.Atoi(numerator)
	b, errB := strconv.Atoi(denominator)
	return a, b, errA == nil && errB == nil && a > 0 && b > 0
}

func parsePositiveInt(value string) int {
	n, err := strconv.Atoi(strings.TrimSpace(value))
	if err != nil || n < 0 {
		return 0
	}
	return n
}

func audioSamplesMilliseconds(samples int64, rate int) int64 {
	if samples <= 0 || rate <= 0 {
		return 0
	}
	return (samples / int64(rate) * 1000) + (samples % int64(rate) * 1000 / int64(rate))
}

func inspectAudioIntegrity(ctx context.Context, tools audioTools, path string, expect audioInspectionExpectation) (audioInspectionResult, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return audioInspectionResult{}, err
	}
	args := []string{"-hide_banner", "-v", "error", "-err_detect", "explode", "-protocol_whitelist", "file", "-select_streams", "a:0", "-show_streams", "-show_packets"}
	entries := "stream=codec_name,sample_rate,channels,bits_per_raw_sample,bits_per_sample,time_base,duration_ts,start_pts:packet=pts,dts,duration,pos,size"
	if expect.decode {
		args = append(args, "-show_frames")
		entries += ":frame=pts,best_effort_timestamp,nb_samples,pkt_pos,pkt_size"
	}
	args = append(args, "-show_entries", entries, "-of", "json", path)
	cmd := tools.command(ctx, "ffprobe.exe", args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return audioInspectionResult{}, err
	}
	var stderr boundedAudioBuffer
	stderr.limit = 64 << 10
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		if ctx.Err() != nil {
			return audioInspectionResult{}, ctx.Err()
		}
		return audioInspectionResult{}, errAudioTools
	}
	state := &audioInspectionState{byPos: make(map[int64]int)}
	var streams []ffprobeStream
	decoder := json.NewDecoder(stdout)
	decoder.UseNumber()
	parseErr := decodeFFprobeObject(decoder, &streams, func(item ffprobeItem) {
		if !expect.decode {
			if item.Type == "" && (item.Pos.set || item.Size.set) {
				item.Type = "packet"
			}
			if item.Type == "frame" {
				return
			}
		}
		state.addItem(item)
	})
	if parseErr != nil {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = stdout.Close()
	}
	waitErr := cmd.Wait()
	if ctx.Err() != nil {
		return audioInspectionResult{}, ctx.Err()
	}

	diagnostic := audioIntegrityDiagnostic{ValidationStage: expect.stage}
	result := audioInspectionResult{}
	if len(streams) == 1 {
		s := streams[0]
		result.codec = strings.ToLower(strings.TrimSpace(s.CodecName))
		result.sampleRate = parsePositiveInt(s.SampleRate)
		result.channels = s.Channels
		result.bitDepth = parsePositiveInt(s.BitsPerRawSample)
		if result.bitDepth == 0 {
			result.bitDepth = s.BitsPerSample
		}
	}
	diagnostic.Codec, diagnostic.SampleRate, diagnostic.BitDepth, diagnostic.Channels = result.codec, result.sampleRate, result.bitDepth, result.channels

	var fullSamples int64
	for _, p := range state.packets {
		if p.validTimes {
			fullSamples += p.duration
		}
		if !expect.decode {
			// A metadata-only packet scan has no decoded frames by design.
			if p.validRange {
				state.decodedSamples += p.effective
			}
			continue
		}
		if !p.seen {
			state.markBad(p, true, false, false)
		}
	}
	var expectedSamples int64
	for _, p := range state.packets {
		if p.effective > 0 {
			expectedSamples += p.effective
		}
	}
	result.fullSamples, result.expectedSamples = fullSamples, expectedSamples
	result.decodedSamples = state.decodedSamples
	diagnostic.ExpectedSamples, diagnostic.DecodedSamples = expectedSamples, state.decodedSamples

	badCount := state.extraFrameBad
	firstBad := 0
	for _, p := range state.packets {
		if p.bad {
			badCount++
			if firstBad == 0 {
				firstBad = p.index
			}
		}
	}
	reportedCodecError := expect.decode && audioDecoderReportedError(stderr.buf.String(), expect.codec)
	if reportedCodecError && badCount == 0 {
		badCount = 1
	}
	diagnostic.InvalidFrameCount = badCount
	diagnostic.FirstInvalidFrame = firstBad
	if firstBad > 0 {
		var before int64
		for i := 0; i < firstBad-1 && i < len(state.packets); i++ {
			if state.packets[i].effective > 0 {
				before += state.packets[i].effective
			}
		}
		diagnostic.FirstInvalidTimeMs = audioSamplesMilliseconds(before, result.sampleRate)
	} else if state.extraFrameBad > 0 {
		diagnostic.FirstInvalidFrame = len(state.packets) + 1
		diagnostic.FirstInvalidTimeMs = audioSamplesMilliseconds(expectedSamples, result.sampleRate)
	}

	// Validate the stream declaration before any subprocess output is judged.
	streamError := ""
	if len(streams) != 1 {
		streamError = "probe_failed"
	} else if result.codec == "" || result.sampleRate <= 0 || result.channels <= 0 {
		streamError = "probe_failed"
	} else if expect.codec != "" && result.codec != expect.codec {
		streamError = "unsupported_codec"
	} else if numerator, denominator, ok := parseTimeBase(streams[0].TimeBase); !ok || numerator != 1 || denominator != result.sampleRate {
		streamError = "metadata_mismatch"
	} else if (expect.sampleRate > 0 && result.sampleRate != expect.sampleRate) || (expect.channels > 0 && result.channels != expect.channels) || (expect.bitDepth > 0 && result.bitDepth != expect.bitDepth) {
		streamError = "metadata_mismatch"
	}

	// Encoded samples must exactly cover each mdat payload for the single ALAC
	// track handled by this downloader. This catches size/offset mismatches that
	// still happen to expose the same number of packets to ffprobe.
	coverageBad := -1
	if len(expect.mdatSpans) > 0 {
		coverageBad = audioPacketCoverageIssue(state.packets, expect.mdatSpans)
		if coverageBad >= 0 && coverageBad < len(state.packets) {
			p := state.packets[coverageBad]
			if !p.bad {
				badCount++
			}
			state.markBad(p, false, false, true)
			if firstBad == 0 || coverageBad+1 < firstBad {
				firstBad = coverageBad + 1
			}
		} else if coverageBad != -1 {
			badCount++
		}
	}

	declarationError := ""
	if expect.declaredSampleCount > 0 && len(state.packets) != expect.declaredSampleCount {
		declarationError = "truncated_audio"
		if missing := expect.declaredSampleCount - len(state.packets); missing > badCount {
			badCount = missing
		}
		if firstBad == 0 && len(state.packets) < expect.declaredSampleCount {
			firstBad = len(state.packets) + 1
		}
	} else if expect.declaredMediaSamples > 0 && fullSamples != expect.declaredMediaSamples {
		if fullSamples < expect.declaredMediaSamples {
			declarationError = "truncated_audio"
		} else {
			declarationError = "sample_timeline_mismatch"
		}
	}
	diagnostic.InvalidFrameCount, diagnostic.FirstInvalidFrame = badCount, firstBad
	if diagnostic.FirstInvalidFrame > 0 && diagnostic.FirstInvalidTimeMs == 0 && firstBad > 1 {
		var before int64
		for i := 0; i < firstBad-1 && i < len(state.packets); i++ {
			if state.packets[i].effective > 0 {
				before += state.packets[i].effective
			}
		}
		diagnostic.FirstInvalidTimeMs = audioSamplesMilliseconds(before, result.sampleRate)
	}

	frameBad, timelineBad, offsetBad := false, false, false
	for _, p := range state.packets {
		frameBad = frameBad || p.frameBad
		timelineBad = timelineBad || p.timelineBad
		offsetBad = offsetBad || p.offsetBad
	}
	if reportedCodecError || expect.decode && waitErr != nil {
		frameBad = true
	}
	if parseErr != nil && len(state.packets) == 0 && len(streams) == 0 {
		return result, newAudioIntegrityError(audioIntegrityDiagnostic{ValidationStage: expect.stage, ValidationError: "probe_failed"})
	}
	if streamError != "" {
		diagnostic.ValidationError = streamError
		return result, newAudioIntegrityError(diagnostic)
	}
	if declarationError != "" {
		diagnostic.ValidationError = declarationError
		return result, newAudioIntegrityError(diagnostic)
	}
	if frameBad {
		if result.codec == "flac" {
			diagnostic.ValidationError = "flac_decode_failed"
		} else {
			diagnostic.ValidationError = "alac_decode_failed"
		}
		return result, newAudioIntegrityError(diagnostic)
	}
	if timelineBad {
		diagnostic.ValidationError = "invalid_timestamps"
		return result, newAudioIntegrityError(diagnostic)
	}
	if offsetBad || coverageBad != -1 {
		diagnostic.ValidationError = "sample_table_mismatch"
		return result, newAudioIntegrityError(diagnostic)
	}
	if expect.decode && expectedSamples != state.decodedSamples {
		diagnostic.ValidationError = "decoded_sample_count_mismatch"
		return result, newAudioIntegrityError(diagnostic)
	}
	if waitErr != nil || parseErr != nil {
		diagnostic.ValidationError = "probe_failed"
		return result, newAudioIntegrityError(diagnostic)
	}
	return result, nil
}

func audioPacketCoverageIssue(packets []*inspectedAudioPacket, mdats []tagSpan) int {
	type interval struct {
		start, end int64
		index      int
	}
	var intervals []interval
	for _, p := range packets {
		if p.validRange {
			intervals = append(intervals, interval{p.pos, p.pos + p.size, p.index})
		}
	}
	sort.Slice(intervals, func(i, j int) bool {
		if intervals[i].start == intervals[j].start {
			return intervals[i].end < intervals[j].end
		}
		return intervals[i].start < intervals[j].start
	})
	spans := append([]tagSpan(nil), mdats...)
	sort.Slice(spans, func(i, j int) bool { return spans[i].start < spans[j].start })
	pos := 0
	for _, m := range spans {
		start, end := m.start+m.header, m.start+m.size
		cursor := start
		if pos < len(intervals) && intervals[pos].end <= start {
			return intervals[pos].index - 1
		}
		for pos < len(intervals) && intervals[pos].start < end {
			in := intervals[pos]
			if in.start != cursor || in.end > end || in.end < in.start {
				if in.index > 0 {
					return in.index - 1
				}
				return -2
			}
			cursor = in.end
			pos++
		}
		if cursor != end {
			return -2
		}
	}
	if pos != len(intervals) {
		return intervals[pos].index - 1
	}
	return -1
}

// alacMediaDeclaration is the container-level timeline for an intentional
// single-track ALAC file. It is derived without decoding any audio payload.
type alacMediaDeclaration struct {
	trackID       uint32
	timescale     uint32
	mediaDuration uint64
	sampleCount   int
	bitDepth      int
	channels      int
	sampleRate    int
	mdatSpans     []tagSpan
}

func parseMediaTimescaleDuration(box *tagBox) (uint32, uint64, error) {
	if box == nil || len(box.data) < 20 || box.data[0] > 1 {
		return 0, 0, errors.New("invalid media header")
	}
	if box.data[0] == 0 {
		return binary.BigEndian.Uint32(box.data[12:16]), uint64(binary.BigEndian.Uint32(box.data[16:20])), nil
	}
	if len(box.data) < 32 {
		return 0, 0, errors.New("truncated media header")
	}
	return binary.BigEndian.Uint32(box.data[20:24]), binary.BigEndian.Uint64(box.data[24:32]), nil
}

func parseALACSampleDescription(stsd *tagBox) (present bool, bitDepth, channels, sampleRate int, err error) {
	if stsd == nil || len(stsd.data) < 8 {
		return false, 0, 0, 0, errors.New("missing sample descriptions")
	}
	count := 0
	entries, err := parseTagBoxes(stsd.data[8:], 0, &count)
	if err != nil || len(entries) == 0 || uint64(len(entries)) != uint64(binary.BigEndian.Uint32(stsd.data[4:])) {
		return false, 0, 0, 0, errors.New("invalid sample descriptions")
	}
	alac := false
	for _, entry := range entries {
		if entry.kind != "alac" {
			continue
		}
		alac = true
		if len(entry.data) < 28 || binary.BigEndian.Uint16(entry.data[6:8]) != 1 || binary.BigEndian.Uint16(entry.data[8:10]) != 0 {
			return true, 0, 0, 0, errors.New("unsupported ALAC sample entry")
		}
		outerChannels := int(binary.BigEndian.Uint16(entry.data[16:18]))
		outerDepth := int(binary.BigEndian.Uint16(entry.data[18:20]))
		childCount := 0
		children, err := parseTagBoxes(entry.data[28:], 0, &childCount)
		if err != nil {
			return true, 0, 0, 0, err
		}
		var config *tagBox
		for _, child := range children {
			if child.kind == "alac" {
				if config != nil {
					return true, 0, 0, 0, errors.New("duplicate ALAC configuration")
				}
				config = child
			}
		}
		if config == nil || len(config.data) != 28 || binary.BigEndian.Uint32(config.data[:4]) != 0 {
			return true, 0, 0, 0, errors.New("invalid ALAC configuration")
		}
		bitDepth = int(config.data[9])
		channels = int(config.data[13])
		sampleRate = int(binary.BigEndian.Uint32(config.data[24:28]))
		if (bitDepth != 16 && bitDepth != 20 && bitDepth != 24 && bitDepth != 32) || channels < 1 || channels > 8 || sampleRate <= 0 || channels != outerChannels || outerDepth != bitDepth {
			return true, 0, 0, 0, errors.New("inconsistent ALAC configuration")
		}
	}
	if alac && len(entries) != 1 {
		return true, 0, 0, 0, errors.New("unsupported multi-description ALAC track")
	}
	return alac, bitDepth, channels, sampleRate, nil
}

func parseSampleSizeCount(box *tagBox) (int, error) {
	if box == nil || len(box.data) < 12 {
		return 0, errors.New("missing or truncated sample size table")
	}
	sampleSize := binary.BigEndian.Uint32(box.data[4:8])
	count := binary.BigEndian.Uint32(box.data[8:12])
	if count > 100_000_000 {
		return 0, errors.New("invalid sample count")
	}
	if sampleSize == 0 {
		if uint64(len(box.data)) != 12+uint64(count)*4 {
			return 0, errors.New("invalid sample size table")
		}
	} else if len(box.data) != 12 {
		return 0, errors.New("invalid fixed sample size table")
	}
	return int(count), nil
}

func parseFragmentSampleCount(box *tagBox, trackID uint32) (int, error) {
	if box == nil || len(box.children) == 0 {
		return 0, errors.New("invalid audio movie fragment")
	}
	total := 0
	for _, traf := range box.children {
		if traf.kind != "traf" {
			continue
		}
		tfhd := traf.child("tfhd")
		if tfhd == nil || len(tfhd.data) < 8 || binary.BigEndian.Uint32(tfhd.data[4:8]) != trackID {
			return 0, errors.New("invalid fragment track")
		}
		runs := 0
		for _, run := range traf.children {
			if run.kind != "trun" {
				continue
			}
			runs++
			if len(run.data) < 8 {
				return 0, errors.New("truncated fragment run")
			}
			count := binary.BigEndian.Uint32(run.data[4:8])
			if count > 100_000_000 || total > 100_000_000-int(count) {
				return 0, errors.New("invalid fragment sample count")
			}
			total += int(count)
		}
		if runs == 0 {
			return 0, errors.New("fragment has no sample runs")
		}
	}
	return total, nil
}

func inspectALACDeclaration(file *os.File, length int64) (*alacMediaDeclaration, bool, error) {
	var mdatSpans, moofSpans []tagSpan
	var movieSpan *tagSpan
	for offset, boxes := int64(0), 0; offset < length; boxes++ {
		if boxes >= 1_000_000 {
			return nil, false, errors.New("too many media boxes")
		}
		span, err := tagHeader(file, offset, length)
		if err != nil {
			return nil, false, err
		}
		switch span.kind {
		case "mdat":
			mdatSpans = append(mdatSpans, span)
		case "moof":
			moofSpans = append(moofSpans, span)
		case "moov":
			if movieSpan != nil {
				return nil, false, errors.New("duplicate movie box")
			}
			copy := span
			movieSpan = &copy
		}
		offset += span.size
	}
	if movieSpan == nil {
		return nil, false, errors.New("missing movie box")
	}
	movie, err := readTagBox(file, *movieSpan)
	if err != nil {
		return nil, false, err
	}
	var tracks []*tagBox
	for _, child := range movie.children {
		if child.kind == "trak" {
			tracks = append(tracks, child)
		}
	}
	found := false
	var declaration *alacMediaDeclaration
	for _, track := range tracks {
		stsd := compatibilityPath(track, "mdia", "minf", "stbl", "stsd")
		present, depth, channels, rate, err := parseALACSampleDescription(stsd)
		if err != nil {
			return nil, present, err
		}
		if !present {
			continue
		}
		found = true
		if declaration != nil || len(tracks) != 1 {
			return nil, true, errors.New("unsupported multi-track ALAC media")
		}
		trackID, _, err := compatibilityHeader(track.child("tkhd"), nil)
		if err != nil || trackID == 0 {
			return nil, true, errors.New("invalid ALAC track ID")
		}
		timescale, duration, err := parseMediaTimescaleDuration(compatibilityPath(track, "mdia", "mdhd"))
		if err != nil || timescale == 0 || int(timescale) != rate || duration == 0 {
			return nil, true, errors.New("invalid ALAC media header")
		}
		declaration = &alacMediaDeclaration{
			trackID: trackID, timescale: timescale, mediaDuration: duration,
			bitDepth: depth, channels: channels, sampleRate: rate, mdatSpans: mdatSpans,
		}
		if len(moofSpans) == 0 {
			stbl := compatibilityPath(track, "mdia", "minf", "stbl")
			count, err := parseSampleSizeCount(stbl.child("stsz"))
			if err != nil {
				return nil, true, err
			}
			declaration.sampleCount = count
		} else {
			if count, err := parseSampleSizeCount(stszOrNil(track)); err == nil && count != 0 {
				return nil, true, errors.New("unsupported hybrid sample table")
			}
			for _, span := range moofSpans {
				moof, err := readTagBox(file, span)
				if err != nil {
					return nil, true, err
				}
				count, err := parseFragmentSampleCount(moof, trackID)
				if err != nil || declaration.sampleCount > 100_000_000-count {
					return nil, true, errors.New("invalid fragmented sample count")
				}
				declaration.sampleCount += count
			}
		}
	}
	if !found {
		return nil, false, nil
	}
	return declaration, true, nil
}

func stszOrNil(track *tagBox) *tagBox {
	stbl := compatibilityPath(track, "mdia", "minf", "stbl")
	if stbl == nil {
		return nil
	}
	return stbl.child("stsz")
}

func validateMediaOutputContext(ctx context.Context, path, stage string) error {
	file, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("inspect downloaded media: %w", err)
	}
	info, statErr := file.Stat()
	if statErr != nil {
		_ = file.Close()
		return fmt.Errorf("inspect downloaded media: %w", statErr)
	}
	if !info.Mode().IsRegular() || info.Size() < 4096 {
		_ = file.Close()
		return errors.New("downloaded media is empty or corrupted")
	}
	if err := validateMediaContainer(file, info.Size()); err != nil {
		_ = file.Close()
		return err
	}
	declaration, found, err := inspectALACDeclaration(file, info.Size())
	closeErr := file.Close()
	if err != nil {
		return newAudioIntegrityError(audioIntegrityDiagnostic{ValidationStage: stage, ValidationError: "sample_table_mismatch"})
	}
	if !found {
		return closeErr
	}
	tools, err := bundledAudioTools()
	if err != nil {
		return err
	}
	_, err = inspectAudioIntegrity(ctx, tools, path, audioInspectionExpectation{
		stage: stage, codec: QualityALAC, sampleRate: declaration.sampleRate,
		bitDepth: declaration.bitDepth, channels: declaration.channels,
		declaredMediaSamples: int64(declaration.mediaDuration), declaredSampleCount: declaration.sampleCount,
		mdatSpans: declaration.mdatSpans, decode: true,
	})
	return err
}

func validateMediaOutputWithTools(ctx context.Context, path, stage string, tools audioTools) error {
	file, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("inspect downloaded media: %w", err)
	}
	info, statErr := file.Stat()
	if statErr != nil {
		_ = file.Close()
		return fmt.Errorf("inspect downloaded media: %w", statErr)
	}
	if !info.Mode().IsRegular() || info.Size() < 4096 {
		_ = file.Close()
		return errors.New("downloaded media is empty or corrupted")
	}
	if err := validateMediaContainer(file, info.Size()); err != nil {
		_ = file.Close()
		return err
	}
	declaration, found, err := inspectALACDeclaration(file, info.Size())
	_ = file.Close()
	if err != nil {
		return newAudioIntegrityError(audioIntegrityDiagnostic{ValidationStage: stage, ValidationError: "sample_table_mismatch"})
	}
	if !found {
		return nil
	}
	_, err = inspectAudioIntegrity(ctx, tools, path, audioInspectionExpectation{
		stage: stage, codec: QualityALAC, sampleRate: declaration.sampleRate,
		bitDepth: declaration.bitDepth, channels: declaration.channels,
		declaredMediaSamples: int64(declaration.mediaDuration), declaredSampleCount: declaration.sampleCount,
		mdatSpans: declaration.mdatSpans, decode: true,
	})
	return err
}

func inspectALACTimeline(ctx context.Context, tools audioTools, path string, stage string) (audioInspectionResult, error) {
	file, err := os.Open(path)
	if err != nil {
		return audioInspectionResult{}, err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return audioInspectionResult{}, err
	}
	if err := validateMediaContainer(file, info.Size()); err != nil {
		_ = file.Close()
		return audioInspectionResult{}, err
	}
	declaration, found, err := inspectALACDeclaration(file, info.Size())
	_ = file.Close()
	if err != nil || !found || declaration == nil {
		return audioInspectionResult{}, errAudioSource
	}
	return inspectAudioIntegrity(ctx, tools, path, audioInspectionExpectation{
		stage: stage, codec: QualityALAC, sampleRate: declaration.sampleRate,
		bitDepth: declaration.bitDepth, channels: declaration.channels,
		declaredMediaSamples: int64(declaration.mediaDuration), declaredSampleCount: declaration.sampleCount,
		mdatSpans: declaration.mdatSpans, decode: false,
	})
}

type digestByteCounter struct {
	hash  hash.Hash
	bytes int64
}

func newDigestByteCounter() *digestByteCounter { return &digestByteCounter{hash: sha256.New()} }
func (d *digestByteCounter) Write(p []byte) (int, error) {
	d.bytes += int64(len(p))
	return d.hash.Write(p)
}
func (d *digestByteCounter) digest() string { return hex.EncodeToString(d.hash.Sum(nil)) }

func decodePCMDigest(ctx context.Context, tools audioTools, path, format string, channels int) (string, int64, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return "", 0, err
	}
	count := newDigestByteCounter()
	cmd := tools.command(ctx, "ffmpeg.exe", "-nostdin", "-hide_banner", "-v", "error", "-xerror", "-err_detect", "explode", "-protocol_whitelist", "file", "-f", format, "-i", path, "-map", "0:a:0", "-c:a", "pcm_s32le", "-f", "s32le", "pipe:1")
	var stderr boundedAudioBuffer
	stderr.limit = 64 << 10
	cmd.Stdout = count
	cmd.Stderr = &stderr
	err = cmd.Run()
	if ctx.Err() != nil {
		return "", 0, ctx.Err()
	}
	if err != nil || count.bytes == 0 || channels <= 0 {
		return "", 0, errors.New("audio decode failed")
	}
	return count.digest(), count.bytes, nil
}

func pcmSamples(bytes int64, channels int) int64 {
	if channels <= 0 || bytes < 0 {
		return 0
	}
	return bytes / (int64(channels) * 4)
}
