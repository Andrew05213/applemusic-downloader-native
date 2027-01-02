package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math"
	"math/rand"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"

	runtimeconfig "github.com/Andrew05213/applemusic_downloader/internal/config"
	"github.com/zhaarey/go-mp4tag"
)

func audioTestTools(t *testing.T) audioTools {
	t.Helper()
	dir, err := filepath.Abs(filepath.Join("..", "electron", "bin", "audio-tools"))
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"ffmpeg.exe", "ffprobe.exe"} {
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			t.Skip("bundled Windows audio tools are not staged")
		}
	}
	return audioTools{dir: dir}
}

type alacFixtureSpec struct {
	rate         int
	bitDepth     int
	samples      int
	uncompressed bool
	fragmented   bool
	seed         int64
}

func writeSyntheticALAC(t *testing.T, tools audioTools, path string, spec alacFixtureSpec) {
	t.Helper()
	if spec.rate <= 0 || (spec.bitDepth != 16 && spec.bitDepth != 24) || spec.samples <= 0 {
		t.Fatal("invalid synthetic ALAC fixture specification")
	}
	if spec.seed == 0 {
		spec.seed = 1
	}
	bytesPerSample := spec.bitDepth / 8
	raw := make([]byte, spec.samples*2*bytesPerSample)
	if spec.uncompressed {
		rng := rand.New(rand.NewSource(spec.seed))
		if _, err := rng.Read(raw); err != nil {
			t.Fatal(err)
		}
	} else {
		phase := float64(spec.seed%17) * 0.19
		for i := 0; i < spec.samples; i++ {
			left := math.Sin(2*math.Pi*440*float64(i)/float64(spec.rate)+phase) + 0.35*math.Sin(2*math.Pi*997*float64(i)/float64(spec.rate)+phase)
			right := math.Sin(2*math.Pi*660*float64(i)/float64(spec.rate)+phase) + 0.25*math.Sin(2*math.Pi*1320*float64(i)/float64(spec.rate)-phase)
			values := [2]float64{left, right}
			for channel, value := range values {
				offset := (i*2 + channel) * bytesPerSample
				if spec.bitDepth == 16 {
					sample := int16(value * 12000)
					binary.LittleEndian.PutUint16(raw[offset:], uint16(sample))
				} else {
					sample := int32(value * 5_000_000)
					raw[offset] = byte(sample)
					raw[offset+1] = byte(sample >> 8)
					raw[offset+2] = byte(sample >> 16)
				}
			}
		}
	}
	rawPath := filepath.Join(t.TempDir(), "fixture.pcm")
	if err := os.WriteFile(rawPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	inputFormat, sampleFormat := "s16le", "s16p"
	if spec.bitDepth == 24 {
		inputFormat, sampleFormat = "s24le", "s32p"
	}
	movFlags := "+faststart"
	if spec.fragmented {
		movFlags = "frag_keyframe+empty_moov+default_base_moof"
	}
	args := []string{
		"-nostdin", "-hide_banner", "-v", "error", "-y",
		"-f", inputFormat, "-ar", strconv.Itoa(spec.rate), "-ac", "2", "-i", rawPath,
		"-c:a", "alac", "-sample_fmt", sampleFormat, "-movflags", movFlags, path,
	}
	var stderr boundedAudioBuffer
	stderr.limit = 16 << 10
	cmd := tools.command(context.Background(), "ffmpeg.exe", args...)
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("generate ALAC fixture: %v", err)
	}
}

type fixturePacketRange struct {
	Pos, Size, PTS, Duration int64
}

func fixturePacketRanges(t *testing.T, tools audioTools, path string) []fixturePacketRange {
	t.Helper()
	cmd := tools.command(context.Background(), "ffprobe.exe", "-v", "error", "-protocol_whitelist", "file", "-select_streams", "a:0", "-show_packets", "-show_entries", "packet=pts,duration,pos,size", "-of", "json", path)
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("probe fixture packets: %v", err)
	}
	var document struct {
		Packets []struct {
			PTS      int64  `json:"pts"`
			Duration int64  `json:"duration"`
			Pos      string `json:"pos"`
			Size     string `json:"size"`
		} `json:"packets"`
	}
	if err := json.Unmarshal(out, &document); err != nil {
		t.Fatal(err)
	}
	packets := make([]fixturePacketRange, 0, len(document.Packets))
	for _, p := range document.Packets {
		pos, errPos := strconv.ParseInt(p.Pos, 10, 64)
		size, errSize := strconv.ParseInt(p.Size, 10, 64)
		if errPos != nil || errSize != nil || pos < 0 || size <= 0 {
			t.Fatalf("invalid fixture packet range %q/%q", p.Pos, p.Size)
		}
		packets = append(packets, fixturePacketRange{pos, size, p.PTS, p.Duration})
	}
	return packets
}

func fixturePacketPayloads(t *testing.T, tools audioTools, path string) [][]byte {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	packets := fixturePacketRanges(t, tools, path)
	payloads := make([][]byte, 0, len(packets))
	for _, p := range packets {
		if p.Pos+p.Size > int64(len(raw)) {
			t.Fatal("fixture packet outside file")
		}
		payloads = append(payloads, append([]byte(nil), raw[p.Pos:p.Pos+p.Size]...))
	}
	return payloads
}

func assertPacketPayloadsEqual(t *testing.T, want, got [][]byte) {
	t.Helper()
	if len(want) != len(got) {
		t.Fatalf("packet count changed: %d -> %d", len(want), len(got))
	}
	for i := range want {
		if !bytes.Equal(want[i], got[i]) {
			t.Fatalf("packet %d payload changed", i+1)
		}
	}
}

func copyFileForTest(t *testing.T, source, destination string) {
	t.Helper()
	raw, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(destination, raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

func patchPacketTails(t *testing.T, source, destination string, tails map[int][]byte, tools audioTools) {
	t.Helper()
	raw, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	packets := fixturePacketRanges(t, tools, source)
	for index, tail := range tails {
		if index < 0 || index >= len(packets) || len(tail) == 0 || int64(len(tail)) > packets[index].Size {
			t.Fatalf("invalid packet patch %d", index)
		}
		start := packets[index].Pos + packets[index].Size - int64(len(tail))
		copy(raw[start:start+int64(len(tail))], tail)
	}
	if err := os.WriteFile(destination, raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

func validateALACFixture(t *testing.T, tools audioTools, path string) (audioInspectionResult, error) {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		t.Fatal(err)
	}
	if err := validateMediaContainer(file, info.Size()); err != nil {
		_ = file.Close()
		t.Fatal(err)
	}
	declaration, found, err := inspectALACDeclaration(file, info.Size())
	_ = file.Close()
	if err != nil || !found {
		t.Fatalf("inspect declaration: found=%v err=%v", found, err)
	}
	return inspectAudioIntegrity(context.Background(), tools, path, audioInspectionExpectation{
		stage: "publish", codec: QualityALAC, sampleRate: declaration.sampleRate,
		bitDepth: declaration.bitDepth, channels: declaration.channels,
		declaredMediaSamples: int64(declaration.mediaDuration), declaredSampleCount: declaration.sampleCount,
		mdatSpans: declaration.mdatSpans, decode: true,
	})
}

func TestALACIntegrityFormatMatrix(t *testing.T) {
	tools := audioTestTools(t)
	for _, tc := range []struct {
		name     string
		rate     int
		bitDepth int
	}{
		{"16bit-44100", 44100, 16},
		{"24bit-48000", 48000, 24},
		{"24bit-96000", 96000, 24},
		{"24bit-192000", 192000, 24},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			valid := filepath.Join(dir, "valid.m4a")
			samples := 3*4096 + 123
			writeSyntheticALAC(t, tools, valid, alacFixtureSpec{rate: tc.rate, bitDepth: tc.bitDepth, samples: samples, seed: 7})
			result, err := validateALACFixture(t, tools, valid)
			if err != nil {
				t.Fatalf("valid ALAC rejected: %v", err)
			}
			if result.expectedSamples != int64(samples) || result.decodedSamples != int64(samples) {
				t.Fatalf("sample counts = %d/%d, want %d", result.expectedSamples, result.decodedSamples, samples)
			}
			if err := validateMediaOutputWithTools(context.Background(), valid, "publish", tools); err != nil {
				t.Fatalf("public validator rejected valid ALAC: %v", err)
			}

			packets := fixturePacketRanges(t, tools, valid)
			compressed := false
			for _, packet := range packets {
				compressed = compressed || packet.Size < 24580
			}
			if !compressed {
				t.Fatal("compressed fixture unexpectedly contains only escape frames")
			}
			corrupt := filepath.Join(dir, "corrupt.m4a")
			patchPacketTails(t, valid, corrupt, map[int][]byte{len(packets) - 1: {0x10, 0x60, 0, 0}}, tools)
			err = validateMediaOutputWithTools(context.Background(), corrupt, "publish", tools)
			diagnostic := audioIntegrityDiagnosticFrom(err)
			if diagnostic == nil {
				t.Fatalf("corrupt ALAC was not diagnosed: %v", err)
			}
			if diagnostic.Codec != QualityALAC || diagnostic.SampleRate != tc.rate || diagnostic.BitDepth != tc.bitDepth || diagnostic.Channels != 2 {
				t.Fatalf("wrong codec properties: %+v", *diagnostic)
			}
			if diagnostic.ExpectedSamples != int64(samples) || diagnostic.DecodedSamples != int64(samples)-packets[len(packets)-1].Duration || diagnostic.InvalidFrameCount != 1 || diagnostic.FirstInvalidFrame != len(packets) {
				t.Fatalf("wrong corrupt-frame diagnostic: %+v; last duration=%d", *diagnostic, packets[len(packets)-1].Duration)
			}
			if want := (int64(len(packets)-1) * 4096 * 1000) / int64(tc.rate); diagnostic.FirstInvalidTimeMs != want {
				t.Fatalf("first invalid time = %d, want %d", diagnostic.FirstInvalidTimeMs, want)
			}
		})
	}
}

func TestALACIntegrityUncompressedFrameCorruption(t *testing.T) {
	tools := audioTestTools(t)
	dir := t.TempDir()
	samples := 5 * 4096
	valid := filepath.Join(dir, "escape.m4a")
	writeSyntheticALAC(t, tools, valid, alacFixtureSpec{rate: 48000, bitDepth: 24, samples: samples, uncompressed: true, seed: 11})
	packets := fixturePacketRanges(t, tools, valid)
	if len(packets) < 4 {
		t.Fatalf("too few fixture packets: %d", len(packets))
	}
	for i, packet := range packets {
		if packet.Size != 24580 {
			t.Fatalf("fixture packet %d is not an escape frame: size=%d", i+1, packet.Size)
		}
	}
	raw, err := os.ReadFile(valid)
	if err != nil {
		t.Fatal(err)
	}
	for i, packet := range packets {
		end := packet.Pos + packet.Size
		if raw[end-2]&1 == 0 || raw[end-1]&0xc0 != 0xc0 {
			t.Fatalf("fixture escape frame %d has unexpected end marker", i+1)
		}
	}
	if _, err := validateALACFixture(t, tools, valid); err != nil {
		t.Fatalf("normal uncompressed ALAC rejected: %v", err)
	}

	for _, tc := range []struct {
		name         string
		patches      map[int][]byte
		firstFrame   int
		invalidCount int
	}{
		{"abnormal-end-marker", map[int][]byte{1: {0, 0, 0, 0}}, 2, 1},
		{"overwritten-tail-four-bytes", map[int][]byte{2: {0x10, 0x60, 0, 0}}, 3, 1},
		{"two-consecutive-invalid", map[int][]byte{1: {0x10, 0x60, 0, 0}, 2: {0x10, 0x60, 0, 0}}, 2, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(dir, tc.name+".m4a")
			patchPacketTails(t, valid, path, tc.patches, tools)
			err := validateMediaOutputWithTools(context.Background(), path, "publish", tools)
			diagnostic := audioIntegrityDiagnosticFrom(err)
			if diagnostic == nil {
				t.Fatalf("corrupt ALAC accepted: %v", err)
			}
			if diagnostic.InvalidFrameCount != tc.invalidCount || diagnostic.FirstInvalidFrame != tc.firstFrame {
				t.Fatalf("invalid frames = %d starting %d, want %d starting %d", diagnostic.InvalidFrameCount, diagnostic.FirstInvalidFrame, tc.invalidCount, tc.firstFrame)
			}
			if diagnostic.ExpectedSamples != int64(samples) || diagnostic.DecodedSamples != int64(samples-tc.invalidCount*4096) {
				t.Fatalf("sample counts = %d/%d", diagnostic.ExpectedSamples, diagnostic.DecodedSamples)
			}
		})
	}
}

func TestALACIntegrityPartialTailAndEditLists(t *testing.T) {
	tools := audioTestTools(t)
	dir := t.TempDir()
	samples := 3*4096 + 1234
	base := filepath.Join(dir, "partial.m4a")
	writeSyntheticALAC(t, tools, base, alacFixtureSpec{rate: 44100, bitDepth: 16, samples: samples, seed: 19})
	result, err := validateALACFixture(t, tools, base)
	if err != nil || result.expectedSamples != int64(samples) || result.decodedSamples != int64(samples) {
		t.Fatalf("partial tail validation = %+v, %v", result, err)
	}

	for _, tc := range []struct {
		name string
		args []string
	}{
		{"leading-edit-trim", []string{"-ss", "0.010", "-i", base, "-c:a", "copy", "-use_editlist", "1"}},
		{"gapless-trailing-trim", []string{"-itsoffset", "0.010", "-i", base, "-c:a", "copy", "-use_editlist", "1"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(dir, tc.name+".m4a")
			args := append([]string{"-nostdin", "-hide_banner", "-v", "error", "-y"}, tc.args...)
			args = append(args, path)
			if out, err := tools.command(context.Background(), "ffmpeg.exe", args...).CombinedOutput(); err != nil {
				t.Fatalf("create edit-list fixture: %v: %s", err, out)
			}
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if compatibilityPath(tagReadMovie(t, raw), "trak", "edts") == nil {
				t.Fatal("fixture has no edit list")
			}
			result, err := validateALACFixture(t, tools, path)
			if err != nil {
				t.Fatalf("valid edit-list ALAC rejected: %v", err)
			}
			if result.expectedSamples <= 0 || result.expectedSamples >= int64(samples) || result.decodedSamples != result.expectedSamples {
				t.Fatalf("trimmed counts = expected %d decoded %d total %d", result.expectedSamples, result.decodedSamples, samples)
			}
			export := audioExport{format: QualityFLAC, dir: tools.dir}
			flacPath := filepath.Join(dir, tc.name+".flac")
			proof, err := export.convertWithProof(context.Background(), path, flacPath)
			if err != nil {
				t.Fatalf("trimmed conversion failed: %v", err)
			}
			if proof.expectedSamples != result.expectedSamples {
				t.Fatalf("trimmed conversion samples = %d, want %d", proof.expectedSamples, result.expectedSamples)
			}
			if err := export.validateConverted(context.Background(), flacPath, proof); err != nil {
				t.Fatalf("trimmed converted PCM verification failed: %v", err)
			}
		})
	}
}

func TestALACIntegrityTruncation(t *testing.T) {
	tools := audioTestTools(t)
	dir := t.TempDir()
	valid := filepath.Join(dir, "valid.m4a")
	writeSyntheticALAC(t, tools, valid, alacFixtureSpec{rate: 48000, bitDepth: 24, samples: 4 * 4096, seed: 23})
	raw, err := os.ReadFile(valid)
	if err != nil {
		t.Fatal(err)
	}
	packets := fixturePacketRanges(t, tools, valid)
	var mdat tagSpan
	found := false
	for offset := int64(0); offset < int64(len(raw)); {
		span, err := tagHeader(bytes.NewReader(raw), offset, int64(len(raw)))
		if err != nil {
			t.Fatal(err)
		}
		if span.kind == "mdat" {
			mdat, found = span, true
		}
		offset += span.size
	}
	if !found || mdat.start+mdat.size != int64(len(raw)) {
		t.Fatal("faststart fixture mdat is not the final box")
	}
	cut := packets[len(packets)-1].Pos
	newLength := cut - mdat.start
	if newLength < mdat.header {
		t.Fatal("cannot construct truncated fixture")
	}
	truncated := append([]byte(nil), raw[:cut]...)
	if mdat.header == 8 {
		binary.BigEndian.PutUint32(truncated[mdat.start:], uint32(newLength))
	} else {
		binary.BigEndian.PutUint64(truncated[mdat.start+8:], uint64(newLength))
	}
	path := filepath.Join(dir, "truncated-valid-boxes.m4a")
	if err := os.WriteFile(path, truncated, 0o600); err != nil {
		t.Fatal(err)
	}
	err = validateMediaOutputWithTools(context.Background(), path, "publish", tools)
	if err == nil {
		t.Fatal("truncated ALAC accepted")
	}
	diagnostic := audioIntegrityDiagnosticFrom(err)
	if diagnostic == nil {
		t.Fatalf("truncated ALAC returned no integrity diagnostic: %v", err)
	}
	if diagnostic.ExpectedSamples == diagnostic.DecodedSamples && diagnostic.InvalidFrameCount == 0 {
		t.Fatalf("truncation not reported: %+v", *diagnostic)
	}

	rawCut := filepath.Join(dir, "raw-cut.m4a")
	if err := os.WriteFile(rawCut, raw[:len(raw)-17], 0o600); err != nil {
		t.Fatal(err)
	}
	if err := validateMediaOutputWithTools(context.Background(), rawCut, "publish", tools); err == nil {
		t.Fatal("raw truncated ALAC accepted")
	}
}

func TestALACIntegrityRejectsNonContiguousPresentationTimestamps(t *testing.T) {
	tools := audioTestTools(t)
	dir := t.TempDir()
	faststart := filepath.Join(dir, "faststart.m4a")
	writeSyntheticALAC(t, tools, faststart, alacFixtureSpec{rate: 48000, bitDepth: 24, samples: 3 * 4096, uncompressed: true, seed: 27})
	base := filepath.Join(dir, "tail-moov.m4a")
	if out, err := tools.command(context.Background(), "ffmpeg.exe", "-v", "error", "-y", "-i", faststart, "-c", "copy", base).CombinedOutput(); err != nil {
		t.Fatalf("create ordinary layout: %v: %s", err, out)
	}
	raw, err := os.ReadFile(base)
	if err != nil {
		t.Fatal(err)
	}
	var moov tagSpan
	for offset := int64(0); offset < int64(len(raw)); {
		span, err := tagHeader(bytes.NewReader(raw), offset, int64(len(raw)))
		if err != nil {
			t.Fatal(err)
		}
		if span.kind == "moov" {
			moov = span
		}
		offset += span.size
	}
	if moov.start+moov.size != int64(len(raw)) {
		t.Fatal("fixture moov is not at the end")
	}
	movie := tagReadMovie(t, raw)
	stbl := compatibilityPath(movie, "trak", "mdia", "minf", "stbl")
	// Keep sample durations and totals native, but give the middle packet a
	// 100-sample presentation offset. PTS no longer equals DTS while decoded
	// frame counts remain valid.
	ctts := compatibilityBoxes("ctts", 0, 3, 1, 0, 1, 100, 1, 0)
	children := make([]*tagBox, 0, len(stbl.children)+1)
	for _, child := range stbl.children {
		children = append(children, child)
		if child.kind == "stts" {
			children = append(children, ctts)
		}
	}
	stbl.children = children
	path := filepath.Join(dir, "timestamp-offset.m4a")
	mutated := append(append([]byte(nil), raw[:moov.start]...), movie.encode()...)
	if err := os.WriteFile(path, mutated, 0o600); err != nil {
		t.Fatal(err)
	}
	err = validateMediaOutputWithTools(context.Background(), path, "publish", tools)
	diagnostic := audioIntegrityDiagnosticFrom(err)
	if diagnostic == nil || diagnostic.ValidationError != "invalid_timestamps" || diagnostic.InvalidFrameCount != 1 || diagnostic.FirstInvalidFrame != 2 || diagnostic.FirstInvalidTimeMs != 85 {
		t.Fatalf("timestamp diagnostic = %v %+v", err, diagnostic)
	}
	if diagnostic.ExpectedSamples != diagnostic.DecodedSamples {
		t.Fatalf("timestamp test does not isolate time metadata: %+v", *diagnostic)
	}
}

func TestALACStagesPreserveEveryEncodedFrame(t *testing.T) {
	tools := audioTestTools(t)
	dir := t.TempDir()
	source := filepath.Join(dir, "fragmented.m4a")
	writeSyntheticALAC(t, tools, source, alacFixtureSpec{rate: 48000, bitDepth: 24, samples: 3 * 4096, uncompressed: true, fragmented: true, seed: 29})
	want := fixturePacketPayloads(t, tools, source)
	if len(want) != 3 {
		t.Fatalf("fragmented fixture packets = %d", len(want))
	}

	work := filepath.Join(dir, "work.m4a")
	copyFileForTest(t, source, work)
	if err := prepareCompatibleAudioContext(context.Background(), work); err != nil {
		t.Fatal(err)
	}
	assertPacketPayloadsEqual(t, want, fixturePacketPayloads(t, tools, work))
	if err := validateMediaOutputWithTools(context.Background(), work, "publish", tools); err != nil {
		t.Fatalf("compatibility output rejected: %v", err)
	}

	cover := filepath.Join(dir, "cover.jpg")
	if err := os.WriteFile(cover, []byte{0xff, 0xd8, 0xff, 0xd9}, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := writeNativeMediaTags(context.Background(), work, &mp4tag.MP4Tags{Title: "Synthetic", Artist: "Fixture"}, cover); err != nil {
		t.Fatal(err)
	}
	assertPacketPayloadsEqual(t, want, fixturePacketPayloads(t, tools, work))
	if err := validateMediaOutputWithTools(context.Background(), work, "publish", tools); err != nil {
		t.Fatalf("tagged output rejected: %v diagnostic=%+v", err, audioIntegrityDiagnosticFrom(err))
	}

	final := filepath.Join(dir, "published.m4a")
	output, err := prepareValidatedOutputContext(context.Background(), final, ExistingPolicySkip, func(path string) error {
		return validateMediaOutputWithTools(context.Background(), path, "publish", tools)
	})
	if err != nil {
		t.Fatal(err)
	}
	defer output.Cleanup()
	tagged, err := os.ReadFile(work)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(output.WorkPath, tagged, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := output.Commit(); err != nil {
		t.Fatal(err)
	}
	published, err := os.ReadFile(final)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(published, tagged) {
		t.Fatal("publish changed bytes")
	}
	assertPacketPayloadsEqual(t, want, fixturePacketPayloads(t, tools, final))
}

func TestFLACConversionIntegrityAndPCMEquality(t *testing.T) {
	tools := audioTestTools(t)
	for _, tc := range []struct {
		name         string
		rate         int
		bitDepth     int
		uncompressed bool
	}{
		{"16bit-compressed", 44100, 16, false},
		{"24bit-escape", 48000, 24, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			source := filepath.Join(dir, "source.m4a")
			samples := 3 * 4096
			writeSyntheticALAC(t, tools, source, alacFixtureSpec{rate: tc.rate, bitDepth: tc.bitDepth, samples: samples, uncompressed: tc.uncompressed, seed: 31})
			export := audioExport{format: QualityFLAC, dir: tools.dir}
			output := filepath.Join(dir, "converted.flac")
			proof, err := export.convertWithProof(context.Background(), source, output)
			if err != nil {
				t.Fatalf("convert: %v", err)
			}
			if proof.expectedSamples != int64(samples) || len(proof.pcmHash) != 64 {
				t.Fatalf("incomplete proof: %+v", proof)
			}
			if err := export.validateConverted(context.Background(), output, proof); err != nil {
				t.Fatalf("converted PCM verification failed: %v", err)
			}
			if err := export.validate(context.Background(), output); err != nil {
				t.Fatalf("converted FLAC validation failed: %v", err)
			}

			other := filepath.Join(dir, "other.m4a")
			writeSyntheticALAC(t, tools, other, alacFixtureSpec{rate: tc.rate, bitDepth: tc.bitDepth, samples: samples, uncompressed: false, seed: 37})
			otherOutput := filepath.Join(dir, "other.flac")
			otherProof, err := export.convertWithProof(context.Background(), other, otherOutput)
			if err != nil {
				t.Fatal(err)
			}
			if otherProof.pcmHash == proof.pcmHash {
				t.Fatal("distinct fixtures produced the same PCM hash")
			}
			err = export.validateConverted(context.Background(), output, otherProof)
			diagnostic := audioIntegrityDiagnosticFrom(err)
			if diagnostic == nil || diagnostic.ValidationError != "pcm_mismatch" || diagnostic.ValidationStage != "conversion_output" {
				t.Fatalf("PCM mismatch not detected: %v %+v", err, diagnostic)
			}
		})
	}
}

func TestFLACConversionRejectsCorruptSourceAndExistingFLAC(t *testing.T) {
	tools := audioTestTools(t)
	dir := t.TempDir()
	source := filepath.Join(dir, "source.m4a")
	writeSyntheticALAC(t, tools, source, alacFixtureSpec{rate: 48000, bitDepth: 24, samples: 4 * 4096, uncompressed: true, seed: 41})
	packets := fixturePacketRanges(t, tools, source)
	corrupt := filepath.Join(dir, "corrupt.m4a")
	patchPacketTails(t, source, corrupt, map[int][]byte{1: {0x10, 0x60, 0, 0}, 2: {0x10, 0x60, 0, 0}}, tools)
	export := audioExport{format: QualityFLAC, dir: tools.dir}
	target := filepath.Join(dir, "target.flac")
	_, err := export.convertWithProof(context.Background(), corrupt, target)
	diagnostic := audioIntegrityDiagnosticFrom(err)
	if diagnostic == nil || diagnostic.ValidationStage != "conversion_source" || diagnostic.InvalidFrameCount != 2 || diagnostic.FirstInvalidFrame != 2 {
		t.Fatalf("corrupt conversion diagnostic = %v %+v", err, diagnostic)
	}
	// The caller owns target cleanup after conversion failure; ensure the
	// final publish path is still absent when the target was a work path.
	if _, err := os.Stat(target); err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}

	validTarget := filepath.Join(dir, "valid.flac")
	proof, err := export.convertWithProof(context.Background(), source, validTarget)
	if err != nil {
		t.Fatal(err)
	}
	if err := export.validateConverted(context.Background(), validTarget, proof); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(validTarget)
	if err != nil {
		t.Fatal(err)
	}
	flacPackets := fixturePacketRanges(t, tools, validTarget)
	if len(flacPackets) == 0 {
		t.Fatal("FLAC fixture has no packets")
	}
	raw[flacPackets[0].Pos+flacPackets[0].Size/2] ^= 0xff
	corruptFLAC := filepath.Join(dir, "corrupt.flac")
	if err := os.WriteFile(corruptFLAC, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := export.validate(context.Background(), corruptFLAC); err == nil {
		t.Fatal("corrupted FLAC accepted")
	}
	err = export.validateConverted(context.Background(), corruptFLAC, proof)
	if diagnostic := audioIntegrityDiagnosticFrom(err); diagnostic == nil || (diagnostic.ValidationError != "flac_decode_failed" && diagnostic.ValidationError != "decoded_sample_count_mismatch") {
		t.Fatalf("converted FLAC corruption diagnostic = %v %+v", err, diagnostic)
	} else if diagnostic.ValidationError == "decoded_sample_count_mismatch" && (diagnostic.ExpectedSamples != 16384 || diagnostic.DecodedSamples != 12288 || diagnostic.InvalidFrameCount != 0) {
		t.Fatalf("FLAC sample-count diagnostic lost evidence: %+v", *diagnostic)
	} else {
		t.Logf("corrupt converted FLAC diagnostic: %+v", *diagnostic)
	}
	skip, err := existingFileDecisionWithValidator(ExistingPolicySkip, corruptFLAC, func(path string) error {
		return export.validate(context.Background(), path)
	})
	if skip || err == nil || audioIntegrityDiagnosticFrom(err) == nil {
		t.Fatalf("corrupt existing FLAC decision = skip %v err %v diag %+v", skip, err, audioIntegrityDiagnosticFrom(err))
	}
	_ = packets
}

func TestAudioIntegrityAtomicPublishAndExistingFileRejection(t *testing.T) {
	tools := audioTestTools(t)
	dir := t.TempDir()
	valid := filepath.Join(dir, "valid.m4a")
	writeSyntheticALAC(t, tools, valid, alacFixtureSpec{rate: 48000, bitDepth: 24, samples: 3 * 4096, uncompressed: true, seed: 43})
	packets := fixturePacketRanges(t, tools, valid)
	corrupt := filepath.Join(dir, "corrupt.m4a")
	patchPacketTails(t, valid, corrupt, map[int][]byte{len(packets) - 1: {0x10, 0x60, 0, 0}}, tools)
	validator := func(path string) error {
		return validateMediaOutputWithTools(context.Background(), path, "publish", tools)
	}

	final := filepath.Join(dir, "published.m4a")
	copyFileForTest(t, valid, final)
	output, err := prepareValidatedOutputContext(context.Background(), final, ExistingPolicyOverwrite, validator)
	if err != nil {
		t.Fatal(err)
	}
	copyFileForTest(t, corrupt, output.WorkPath)
	if err := output.Commit(); err == nil || audioIntegrityDiagnosticFrom(err) == nil {
		t.Fatalf("corrupt replacement was not rejected with integrity diagnostic: %v", err)
	}
	if after, err := os.ReadFile(final); err != nil || !bytes.Equal(after, mustReadFile(t, valid)) {
		t.Fatal("failed commit changed existing final file")
	}
	workPath := output.WorkPath
	output.Cleanup()
	if _, err := os.Stat(workPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed commit cleanup left %s: %v", workPath, err)
	}

	newFinal := filepath.Join(dir, "new.m4a")
	newOutput, err := prepareValidatedOutputContext(context.Background(), newFinal, ExistingPolicySkip, validator)
	if err != nil {
		t.Fatal(err)
	}
	copyFileForTest(t, corrupt, newOutput.WorkPath)
	if err := newOutput.Commit(); err == nil || audioIntegrityDiagnosticFrom(err) == nil {
		t.Fatalf("corrupt new output was not rejected: %v", err)
	}
	if _, err := os.Stat(newFinal); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("corrupt new output was published: %v", err)
	}
	newOutput.Cleanup()

	skip, err := existingFileDecisionWithValidator(ExistingPolicySkip, corrupt, validator)
	if skip || err == nil || audioIntegrityDiagnosticFrom(err) == nil {
		t.Fatalf("corrupt existing ALAC decision = skip %v err %v diag %+v", skip, err, audioIntegrityDiagnosticFrom(err))
	}
	_, err = prepareValidatedOutputContext(context.Background(), corrupt, ExistingPolicySkip, validator)
	if err == nil || audioIntegrityDiagnosticFrom(err) == nil {
		t.Fatalf("corrupt existing ALAC reached download path: %v", err)
	}
}

func mustReadFile(t *testing.T, path string) []byte {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestALACIntegrityThreeConcurrentAndCancellation(t *testing.T) {
	tools := audioTestTools(t)
	dir := t.TempDir()
	path := filepath.Join(dir, "concurrent.m4a")
	writeSyntheticALAC(t, tools, path, alacFixtureSpec{rate: 48000, bitDepth: 24, samples: 4 * 4096, uncompressed: true, seed: 47})
	start := make(chan struct{})
	errorsCh := make(chan error, 3)
	var wait sync.WaitGroup
	for i := 0; i < 3; i++ {
		wait.Add(1)
		go func() {
			defer wait.Done()
			<-start
			errorsCh <- validateMediaOutputWithTools(context.Background(), path, "publish", tools)
		}()
	}
	close(start)
	wait.Wait()
	close(errorsCh)
	for err := range errorsCh {
		if err != nil {
			t.Fatalf("concurrent validation failed: %v", err)
		}
	}

	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	err := validateMediaOutputWithTools(canceled, path, "publish", tools)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled validation error = %v, want context.Canceled", err)
	}
}

func TestAudioIntegrityDiagnosticMessageAndSanitization(t *testing.T) {
	input := audioIntegrityDiagnostic{
		Codec: "ALAC", SampleRate: 48000, BitDepth: 24, Channels: 2,
		ExpectedSamples: 10000, DecodedSamples: 9000, InvalidFrameCount: 2,
		FirstInvalidFrame: 3, FirstInvalidTimeMs: 125000,
		ValidationStage: "publish", ValidationError: "alac_decode_failed",
	}
	err := newAudioIntegrityError(input)
	code, message := downloadItemDiagnostic("publish", err)
	if code != "validation_failed" || message != "音频完整性校验失败，02:05 附近检测到 2 个异常音频帧。" {
		t.Fatalf("download diagnostic = %q %q", code, message)
	}
	diagnostic := audioIntegrityDiagnosticFrom(err)
	if diagnostic == nil || diagnostic.Codec != "alac" || diagnostic.ExpectedSamples != 10000 || diagnostic.InvalidFrameCount != 2 {
		t.Fatalf("diagnostic round trip = %+v", diagnostic)
	}
	bad := audioIntegrityDiagnostic{
		Codec: "alac\n/secret/path", SampleRate: -1, BitDepth: 200, Channels: 999,
		InvalidFrameCount: -2, FirstInvalidTimeMs: -5, ValidationStage: "/secret", ValidationError: "/secret",
	}
	sanitized := sanitizeAudioIntegrity(&bad)
	if sanitized == nil || sanitized.Codec != "" || sanitized.SampleRate != 0 || sanitized.BitDepth != 0 || sanitized.Channels != 0 || sanitized.ValidationStage != "" || sanitized.ValidationError != "integrity_failed" {
		t.Fatalf("unsafe diagnostic survived sanitization: %+v", sanitized)
	}
	payload, err := json.Marshal(sanitized)
	if err != nil || bytes.Contains(payload, []byte("secret")) {
		t.Fatalf("sanitized JSON leaked private text: %s %v", payload, err)
	}
}

func TestAudioIntegrityDiagnosticPersistsAndExports(t *testing.T) {
	ctx := context.Background()
	store, err := OpenJobStore(filepath.Join(t.TempDir(), "jobs.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	jobs, err := store.Create(ctx, CreateJobsRequest{URLs: []string{"https://music.apple.com/us/album/example/1"}, Quality: QualityALAC})
	if err != nil {
		t.Fatal(err)
	}
	job := jobs[0]
	if _, err := store.ClaimNext(ctx); err != nil {
		t.Fatal(err)
	}
	diagnostic := &audioIntegrityDiagnostic{
		Codec: QualityALAC, SampleRate: 48000, BitDepth: 24, Channels: 2,
		ExpectedSamples: 10000, DecodedSamples: 9000, InvalidFrameCount: 2,
		FirstInvalidFrame: 3, FirstInvalidTimeMs: 125000,
		ValidationStage: "publish", ValidationError: "alac_decode_failed",
		IntegrityPolicy:        runtimeconfig.AudioIntegrityStrictLossless,
		OriginalDecodedSamples: 9000, FinalDecodedSamples: 9000,
	}
	item := JobItemInput{
		SourceID: "7", Status: JobItemStatusFailed, ErrorCode: "validation_failed",
		ErrorMessage: "音频完整性校验失败，02:05 附近检测到 2 个异常音频帧。", AudioIntegrity: diagnostic,
	}
	protocolItem, ok := parseLegacyJobItem(encodeLegacyJobItem(item))
	if !ok || protocolItem.AudioIntegrity == nil || *protocolItem.AudioIntegrity != *diagnostic {
		t.Fatalf("child protocol lost audio integrity diagnostic: %+v", protocolItem)
	}
	if _, err := store.Complete(ctx, job.ID, JobStatusFailed, JobResult{Total: 1, Failed: 1, Items: []JobItemInput{item}}, "", ""); err != nil {
		t.Fatal(err)
	}
	loaded, err := store.Get(ctx, job.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(loaded.Items) != 1 || loaded.Items[0].AudioIntegrity == nil || *loaded.Items[0].AudioIntegrity != *diagnostic {
		t.Fatalf("stored integrity diagnostic = %+v", loaded.Items)
	}
	diagnosticJobs, err := store.diagnosticJobs(ctx)
	if err != nil || len(diagnosticJobs) != 1 || len(diagnosticJobs[0].Items) != 1 || diagnosticJobs[0].Items[0].AudioIntegrity == nil || *diagnosticJobs[0].Items[0].AudioIntegrity != *diagnostic {
		t.Fatalf("exported integrity diagnostic = %+v, %v", diagnosticJobs, err)
	}
	payload, err := json.Marshal(diagnosticJobs)
	if err != nil || bytes.Contains(payload, []byte("music.apple.com")) || bytes.Contains(payload, []byte("example/1")) {
		t.Fatalf("diagnostic export leaked job data: %s %v", payload, err)
	}
	if _, err := store.Retry(ctx, job.ID); err != nil {
		t.Fatal(err)
	}
	claimed, err := store.ClaimNext(ctx)
	if err != nil || claimed == nil {
		t.Fatalf("claim retried job: %v", err)
	}
	retried, err := store.Get(ctx, job.ID)
	if err != nil || len(retried.Items) != 1 || retried.Items[0].AudioIntegrity != nil {
		t.Fatalf("retry retained stale integrity diagnostic: %+v, %v", retried.Items, err)
	}
}

func TestAudioRepairDiagnosticPersistsExportsAndItemPage(t *testing.T) {
	ctx := context.Background()
	store, err := OpenJobStore(filepath.Join(t.TempDir(), "jobs.db"))
	if err != nil {
		t.Fatal(err)
	}
	manager, err := NewJobManager(store, completedJobExecutor{})
	if err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	defer store.Close()
	jobs, err := store.Create(ctx, CreateJobsRequest{URLs: []string{"https://music.apple.com/us/album/example/2"}, Quality: QualityALAC})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.ClaimNext(ctx); err != nil {
		t.Fatal(err)
	}
	repair := &audioIntegrityDiagnostic{
		Codec: QualityALAC, SampleRate: 48000, BitDepth: 24, Channels: 2,
		ExpectedSamples: 12417600, DecodedSamples: 12417600, InvalidFrameCount: 5,
		FirstInvalidFrame: 807, FirstInvalidTimeMs: 68778, ValidationStage: "publish",
		IntegrityPolicy: runtimeconfig.AudioIntegrityCompatible, RepairApplied: true,
		RepairType: audioIntegrityRepairEscapeEnd, RepairedFrameCount: 5,
		PotentiallyAffectedSamples: 5, OriginalDecodedSamples: 12397120,
		FinalDecodedSamples: 12417600, PostRepairValidated: true,
	}
	item := JobItemInput{SourceID: "9", Status: JobItemStatusSucceeded, AudioIntegrity: repair}
	if _, err := store.Complete(ctx, jobs[0].ID, JobStatusSucceeded, JobResult{Total: 1, Succeeded: 1, Items: []JobItemInput{item}}, "", ""); err != nil {
		t.Fatal(err)
	}
	loaded, err := store.Get(ctx, jobs[0].ID)
	if err != nil || len(loaded.Items) != 1 || loaded.Items[0].AudioIntegrity == nil || *loaded.Items[0].AudioIntegrity != *repair {
		t.Fatalf("stored repaired item = %+v err=%v", loaded.Items, err)
	}
	page, err := manager.ItemPage(ctx, jobs[0].ID, 0, 10)
	if err != nil || len(page.Items) != 1 || page.Items[0].Status != JobItemStatusSucceeded || page.Items[0].AudioIntegrity == nil || *page.Items[0].AudioIntegrity != *repair {
		t.Fatalf("item page repaired entry = %+v err=%v", page, err)
	}
	diagnosticJobs, err := store.diagnosticJobs(ctx)
	if err != nil || len(diagnosticJobs) != 1 || len(diagnosticJobs[0].Items) != 1 || diagnosticJobs[0].Items[0].Status != JobItemStatusSucceeded || diagnosticJobs[0].Items[0].AudioIntegrity == nil || *diagnosticJobs[0].Items[0].AudioIntegrity != *repair {
		t.Fatalf("exported repaired item = %+v err=%v", diagnosticJobs, err)
	}
	payload, err := json.Marshal(diagnosticJobs)
	if err != nil || bytes.Contains(payload, []byte("music.apple.com")) || bytes.Contains(payload, []byte("album/example")) {
		t.Fatalf("repair diagnostic export leaked job data: %s err=%v", payload, err)
	}
}

func TestALACIntegrityLocalFixture(t *testing.T) {
	fixture := os.Getenv("AMDL_ALAC_INTEGRITY_FIXTURE")
	if fixture == "" {
		t.Skip("local media fixture not requested")
	}
	tools := audioTestTools(t)
	err := validateMediaOutputWithTools(context.Background(), fixture, "publish", tools)
	diagnostic := audioIntegrityDiagnosticFrom(err)
	if diagnostic == nil {
		t.Fatalf("local fixture was not rejected with integrity diagnostic: %v", err)
	}
	t.Logf("diagnostic=%+v message=%s", *diagnostic, formatAudioIntegrityMessage(*diagnostic))
	export := audioExport{format: QualityFLAC, dir: tools.dir}
	target := filepath.Join(t.TempDir(), "rejected.flac")
	_, convertErr := export.convertWithProof(context.Background(), fixture, target)
	convertDiagnostic := audioIntegrityDiagnosticFrom(convertErr)
	if convertDiagnostic == nil || convertDiagnostic.ValidationStage != "conversion_source" {
		t.Fatalf("local FLAC conversion did not reject corrupt source with frame diagnostic: %v %+v", convertErr, convertDiagnostic)
	}
	t.Logf("conversion_source=%+v message=%s", *convertDiagnostic, formatAudioIntegrityMessage(*convertDiagnostic))
}

func rewriteALACSampleDescriptions(t *testing.T, tools audioTools, source, destination string, mutate func([]*tagBox) []*tagBox) {
	t.Helper()
	base := filepath.Join(t.TempDir(), "tail-moov.m4a")
	if out, err := tools.command(context.Background(), "ffmpeg.exe", "-v", "error", "-y", "-i", source, "-c", "copy", base).CombinedOutput(); err != nil {
		t.Fatalf("create tail-moov fixture: %v: %s", err, out)
	}
	raw, err := os.ReadFile(base)
	if err != nil {
		t.Fatal(err)
	}
	var moov tagSpan
	for offset := int64(0); offset < int64(len(raw)); {
		span, err := tagHeader(bytes.NewReader(raw), offset, int64(len(raw)))
		if err != nil {
			t.Fatal(err)
		}
		if span.kind == "moov" {
			moov = span
		}
		offset += span.size
	}
	if moov.size == 0 || moov.start+moov.size != int64(len(raw)) {
		t.Fatal("fixture moov is not the final box")
	}
	movie := tagReadMovie(t, raw)
	stsd := compatibilityPath(movie, "trak", "mdia", "minf", "stbl", "stsd")
	count := 0
	entries, err := parseTagBoxes(stsd.data[8:], 0, &count)
	if err != nil {
		t.Fatal(err)
	}
	entries = mutate(entries)
	data := append([]byte(nil), stsd.data[:8]...)
	binary.BigEndian.PutUint32(data[4:8], uint32(len(entries)))
	for _, entry := range entries {
		data = append(data, entry.encode()...)
	}
	stsd.data = data
	mutated := append(append([]byte(nil), raw[:moov.start]...), movie.encode()...)
	if err := os.WriteFile(destination, mutated, 0o600); err != nil {
		t.Fatal(err)
	}
}

func cloneTagBox(box *tagBox) *tagBox {
	return &tagBox{kind: box.kind, data: append([]byte(nil), box.data...), prefix: append([]byte(nil), box.prefix...), container: box.container, large: box.large}
}

func TestALACIntegrityLegacyOuterDepthAndMultipleDescriptions(t *testing.T) {
	tools := audioTestTools(t)
	dir := t.TempDir()
	samples := 3 * 4096
	faststart := filepath.Join(dir, "faststart.m4a")
	writeSyntheticALAC(t, tools, faststart, alacFixtureSpec{rate: 48000, bitDepth: 24, samples: samples, uncompressed: true, seed: 53})

	for _, tc := range []struct {
		name   string
		mutate func([]*tagBox) []*tagBox
	}{
		{"outer-16-inner-24", func(entries []*tagBox) []*tagBox {
			binary.BigEndian.PutUint16(entries[0].data[18:20], 16)
			return entries
		}},
		{"duplicate-descriptions", func(entries []*tagBox) []*tagBox {
			first, second := entries[0], cloneTagBox(entries[0])
			binary.BigEndian.PutUint16(first.data[18:20], 16)
			binary.BigEndian.PutUint16(second.data[18:20], 24)
			return []*tagBox{first, second}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			valid := filepath.Join(dir, tc.name+"-valid.m4a")
			rewriteALACSampleDescriptions(t, tools, faststart, valid, tc.mutate)
			beforeValid := mustReadFile(t, valid)
			result, err := validateALACFixture(t, tools, valid)
			if err != nil || result.bitDepth != 24 || result.channels != 2 || result.expectedSamples != int64(samples) {
				t.Fatalf("legacy ALAC rejected: result=%+v err=%v", result, err)
			}
			if !bytes.Equal(beforeValid, mustReadFile(t, valid)) {
				t.Fatal("read-only validation changed legacy ALAC")
			}
			declaration, found, err := func() (*alacMediaDeclaration, bool, error) {
				file, err := os.Open(valid)
				if err != nil {
					return nil, false, err
				}
				defer file.Close()
				info, err := file.Stat()
				if err != nil {
					return nil, false, err
				}
				return inspectALACDeclaration(file, info.Size())
			}()
			if err != nil || !found || declaration.bitDepth != 24 || declaration.repairConfig == nil {
				t.Fatalf("legacy declaration = %+v found=%v err=%v", declaration, found, err)
			}

			corrupt := filepath.Join(dir, tc.name+"-corrupt.m4a")
			patchPacketTails(t, valid, corrupt, map[int][]byte{1: {0x10, 0x60, 0, 0}}, tools)
			diagnostic, err := processALACFileWithTools(context.Background(), &tools, corrupt, runtimeconfig.AudioIntegrityCompatible, "publish", true)
			if err != nil || diagnostic == nil || !diagnostic.RepairApplied || diagnostic.RepairedFrameCount != 1 || diagnostic.BitDepth != 24 || diagnostic.OriginalDecodedSamples != int64(samples-4096) || diagnostic.FinalDecodedSamples != int64(samples) {
				t.Fatalf("legacy repair diagnostic = %+v err=%v", diagnostic, err)
			}
			if err := validateMediaOutputWithTools(context.Background(), corrupt, "publish", tools); err != nil {
				t.Fatalf("repaired legacy ALAC rejected: %v", err)
			}
		})
	}
	// Multiple ALAC descriptions with different inner depths are still valid
	// container metadata when samples reference one of them; bit depth must be
	// learned from decoding instead of rejecting the track before FFprobe runs.
	different := filepath.Join(dir, "different-inner-descriptions.m4a")
	rewriteALACSampleDescriptions(t, tools, faststart, different, func(entries []*tagBox) []*tagBox {
		first, second := entries[0], cloneTagBox(entries[0])
		binary.BigEndian.PutUint16(first.data[18:20], 16)
		binary.BigEndian.PutUint16(second.data[18:20], 16)
		second.data[45] = 16 // Inner ALAC configuration bit depth.
		return []*tagBox{first, second}
	})
	result, err := validateALACFixture(t, tools, different)
	if err != nil || result.bitDepth != 24 || result.decodedSamples != int64(samples) {
		t.Fatalf("different ALAC descriptions rejected: result=%+v err=%v", result, err)
	}
}

func TestALACKnownEscapeFrameCompatibilityRepair(t *testing.T) {
	tools := audioTestTools(t)
	for _, tc := range []struct {
		name             string
		rate, bitDepth   int
		size             int64
		affectedPerFrame int
	}{
		{"16bit-44100", 44100, 16, 16388, 2},
		{"24bit-48000", 48000, 24, 24580, 1},
		{"24bit-96000", 96000, 24, 24580, 1},
		{"24bit-192000", 192000, 24, 24580, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			samples := 5 * 4096
			valid := filepath.Join(dir, "valid.m4a")
			writeSyntheticALAC(t, tools, valid, alacFixtureSpec{rate: tc.rate, bitDepth: tc.bitDepth, samples: samples, uncompressed: true, seed: int64(tc.rate)})
			packets := fixturePacketRanges(t, tools, valid)
			for i, packet := range packets {
				if packet.Size != tc.size {
					t.Fatalf("escape frame %d size = %d, want %d", i+1, packet.Size, tc.size)
				}
			}
			corrupt := filepath.Join(dir, "corrupt.m4a")
			patchPacketTails(t, valid, corrupt, map[int][]byte{1: {0x10, 0x60, 0, 0}}, tools)
			before := mustReadFile(t, corrupt)
			diagnostic, err := processALACFileWithTools(context.Background(), &tools, corrupt, runtimeconfig.AudioIntegrityCompatible, "publish", true)
			if err != nil || diagnostic == nil {
				t.Fatalf("known escape repair failed: %v diagnostic=%+v", err, diagnostic)
			}
			if !diagnostic.RepairApplied || !diagnostic.PostRepairValidated || diagnostic.RepairType != audioIntegrityRepairEscapeEnd || diagnostic.RepairedFrameCount != 1 || diagnostic.PotentiallyAffectedSamples != tc.affectedPerFrame || diagnostic.InvalidFrameCount != 1 || diagnostic.FirstInvalidFrame != 2 || diagnostic.ExpectedSamples != int64(samples) || diagnostic.OriginalDecodedSamples != int64(samples-4096) || diagnostic.FinalDecodedSamples != int64(samples) || diagnostic.DecodedSamples != int64(samples) || diagnostic.ValidationError != "" || diagnostic.IntegrityPolicy != runtimeconfig.AudioIntegrityCompatible || diagnostic.BitDepth != tc.bitDepth || diagnostic.SampleRate != tc.rate {
				t.Fatalf("repair diagnostic = %+v", *diagnostic)
			}
			after := mustReadFile(t, corrupt)
			if len(before) != len(after) {
				t.Fatal("repair changed file length")
			}
			changed := 0
			for i, packet := range packets {
				start, end := packet.Pos, packet.Pos+packet.Size
				b, a := before[start:end], after[start:end]
				if i == 1 {
					if !bytes.Equal(b[:len(b)-2], a[:len(a)-2]) || !bytes.Equal(b[len(b)-4:], []byte{0x10, 0x60, 0, 0}) || !bytes.Equal(a[len(a)-4:], []byte{0x10, 0x60, 1, 0xc0}) {
						t.Fatal("repair changed PCM data bits outside END/padding")
					}
					changed++
				} else if !bytes.Equal(b, a) {
					t.Fatalf("normal frame %d changed", i+1)
				}
			}
			if changed != 1 {
				t.Fatalf("changed frames = %d", changed)
			}
			if _, err := validateALACFixture(t, tools, corrupt); err != nil {
				t.Fatalf("repaired file failed strict validation: %v", err)
			}
			if leftovers, _ := filepath.Glob(filepath.Join(dir, ".amdl-repair-*")); len(leftovers) != 0 {
				t.Fatalf("repair left temporary files: %v", leftovers)
			}
			postBytes := mustReadFile(t, corrupt)
			again, err := processALACFileWithTools(context.Background(), &tools, corrupt, runtimeconfig.AudioIntegrityCompatible, "publish", true)
			if err != nil || again != nil || !bytes.Equal(postBytes, mustReadFile(t, corrupt)) {
				t.Fatalf("repair is not idempotent: diag=%+v err=%v", again, err)
			}
		})
	}
}

func TestALACEscapeRepairConsecutiveUnknownConcurrentAndCanceled(t *testing.T) {
	tools := audioTestTools(t)
	dir := t.TempDir()
	samples := 5 * 4096
	valid := filepath.Join(dir, "valid.m4a")
	writeSyntheticALAC(t, tools, valid, alacFixtureSpec{rate: 48000, bitDepth: 24, samples: samples, uncompressed: true, seed: 59})

	consecutive := filepath.Join(dir, "consecutive.m4a")
	patchPacketTails(t, valid, consecutive, map[int][]byte{1: {0x10, 0x60, 0, 0}, 2: {0x10, 0x60, 0, 0}}, tools)
	diagnostic, err := processALACFileWithTools(context.Background(), &tools, consecutive, runtimeconfig.AudioIntegrityCompatible, "publish", true)
	if err != nil || diagnostic == nil || diagnostic.RepairedFrameCount != 2 || diagnostic.InvalidFrameCount != 2 || diagnostic.FirstInvalidFrame != 2 || diagnostic.OriginalDecodedSamples != int64(samples-2*4096) || diagnostic.FinalDecodedSamples != int64(samples) || diagnostic.PotentiallyAffectedSamples != 2 {
		t.Fatalf("consecutive repair = %+v err=%v", diagnostic, err)
	}

	for _, unknown := range [][]byte{{0x10, 0x60, 0, 1}, {0, 0, 0, 0}} {
		path := filepath.Join(dir, "unknown-"+strconv.Itoa(int(unknown[3]))+".m4a")
		patchPacketTails(t, valid, path, map[int][]byte{1: unknown}, tools)
		before := mustReadFile(t, path)
		diagnostic, err := processALACFileWithTools(context.Background(), &tools, path, runtimeconfig.AudioIntegrityCompatible, "publish", true)
		if err == nil || diagnostic != nil || !bytes.Equal(before, mustReadFile(t, path)) {
			t.Fatalf("unknown corruption repaired or changed: %v", err)
		}
		failure := audioIntegrityDiagnosticFrom(err)
		if failure == nil || failure.RepairApplied || failure.IntegrityPolicy != runtimeconfig.AudioIntegrityCompatible || failure.InvalidFrameCount != 1 {
			t.Fatalf("unknown corruption diagnostic = %+v", failure)
		}
		if leftovers, _ := filepath.Glob(filepath.Join(dir, ".amdl-repair-*")); len(leftovers) != 0 {
			t.Fatalf("unknown corruption left repair temp files: %v", leftovers)
		}
	}

	strict := filepath.Join(dir, "strict.m4a")
	patchPacketTails(t, valid, strict, map[int][]byte{1: {0x10, 0x60, 0, 0}}, tools)
	strictBefore := mustReadFile(t, strict)
	_, err = processALACFileWithTools(context.Background(), &tools, strict, runtimeconfig.AudioIntegrityStrictLossless, "publish", true)
	strictDiagnostic := audioIntegrityDiagnosticFrom(err)
	if strictDiagnostic == nil || strictDiagnostic.IntegrityPolicy != runtimeconfig.AudioIntegrityStrictLossless || strictDiagnostic.RepairApplied || strictDiagnostic.InvalidFrameCount != 1 || strictDiagnostic.FirstInvalidFrame != 2 || strictDiagnostic.PotentiallyAffectedSamples != 1 || !bytes.Equal(strictBefore, mustReadFile(t, strict)) {
		t.Fatalf("strict mode = %+v err=%v", strictDiagnostic, err)
	}

	readOnly := filepath.Join(dir, "read-only.m4a")
	copyFileForTest(t, strict, readOnly)
	readOnlyBefore := mustReadFile(t, readOnly)
	_, err = processALACFileWithTools(context.Background(), &tools, readOnly, runtimeconfig.AudioIntegrityCompatible, "existing_file", false)
	readOnlyDiagnostic := audioIntegrityDiagnosticFrom(err)
	if readOnlyDiagnostic == nil || readOnlyDiagnostic.RepairApplied || readOnlyDiagnostic.IntegrityPolicy != runtimeconfig.AudioIntegrityCompatible || !bytes.Equal(readOnlyBefore, mustReadFile(t, readOnly)) {
		t.Fatalf("read-only existing file changed: %+v err=%v", readOnlyDiagnostic, err)
	}

	paths := make([]string, 3)
	for i := range paths {
		paths[i] = filepath.Join(dir, "concurrent-"+strconv.Itoa(i)+".m4a")
		copyFileForTest(t, strict, paths[i])
	}
	start := make(chan struct{})
	errorsCh := make(chan error, len(paths))
	var wait sync.WaitGroup
	for _, path := range paths {
		wait.Add(1)
		go func(path string) {
			defer wait.Done()
			<-start
			diagnostic, err := processALACFileWithTools(context.Background(), &tools, path, runtimeconfig.AudioIntegrityCompatible, "publish", true)
			if err == nil && (diagnostic == nil || !diagnostic.RepairApplied || diagnostic.RepairedFrameCount != 1) {
				err = errors.New("concurrent repair produced no applied diagnostic")
			}
			errorsCh <- err
		}(path)
	}
	close(start)
	wait.Wait()
	close(errorsCh)
	for err := range errorsCh {
		if err != nil {
			t.Fatalf("concurrent repair failed: %v", err)
		}
	}

	cancelPath := filepath.Join(dir, "canceled.m4a")
	copyFileForTest(t, strict, cancelPath)
	cancelBefore := mustReadFile(t, cancelPath)
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	_, err = processALACFileWithTools(canceled, &tools, cancelPath, runtimeconfig.AudioIntegrityCompatible, "publish", true)
	if !errors.Is(err, context.Canceled) || !bytes.Equal(cancelBefore, mustReadFile(t, cancelPath)) {
		t.Fatalf("canceled repair err=%v changed=%v", err, !bytes.Equal(cancelBefore, mustReadFile(t, cancelPath)))
	}
}

func TestALACEscapeSyntaxRejectsMalformedOrUnknownFrames(t *testing.T) {
	tools := audioTestTools(t)
	dir := t.TempDir()
	valid := filepath.Join(dir, "valid.m4a")
	writeSyntheticALAC(t, tools, valid, alacFixtureSpec{rate: 48000, bitDepth: 24, samples: 3 * 4096, uncompressed: true, seed: 61})
	packet := fixturePacketPayloads(t, tools, valid)[0]
	cfg := alacCodecConfig{FrameLength: 4096, BitDepth: 24, Channels: 2}
	if got := analyzeALACEscapeFrame(packet, cfg, 4096); got.classification != alacEscapeNormal {
		t.Fatalf("normal escape classification = %+v", got)
	}
	modified := func(change func([]byte)) []byte {
		copy := append([]byte(nil), packet...)
		change(copy)
		return copy
	}
	for name, data := range map[string][]byte{
		"truncated":          packet[:len(packet)-1],
		"extra-byte":         append(append([]byte(nil), packet...), 0),
		"wrong-sample-count": modified(func(b []byte) {}),
		"compressed-flag":    modified(func(b []byte) { b[2] &^= 0x02 }),
		"unknown-tail":       modified(func(b []byte) { copy(b[len(b)-4:], []byte{0x10, 0x60, 0, 1}) }),
	} {
		expected := uint32(4096)
		if name == "wrong-sample-count" {
			expected = 4095
		}
		if got := analyzeALACEscapeFrame(data, cfg, expected); got.classification != alacEscapeNotCandidate {
			t.Fatalf("%s classified as %+v", name, got)
		}
	}
	known := modified(func(b []byte) { copy(b[len(b)-4:], []byte{0x10, 0x60, 0, 0}) })
	if got := analyzeALACEscapeFrame(known, cfg, 4096); got.classification != alacEscapeKnownAnomaly || got.affectedSamples != 1 {
		t.Fatalf("known anomaly classification = %+v", got)
	}
}

func TestKnownALACEscapeRepairBeforeFLACAndMP3Transcode(t *testing.T) {
	tools := audioTestTools(t)
	dir := t.TempDir()
	samples := 4 * 4096
	valid := filepath.Join(dir, "valid.m4a")
	writeSyntheticALAC(t, tools, valid, alacFixtureSpec{rate: 48000, bitDepth: 24, samples: samples, uncompressed: true, seed: 67})
	corruptBase := filepath.Join(dir, "corrupt.m4a")
	patchPacketTails(t, valid, corruptBase, map[int][]byte{1: {0x10, 0x60, 0, 0}}, tools)

	for _, format := range []string{QualityFLAC, QualityMP3} {
		t.Run(format, func(t *testing.T) {
			export := audioExport{format: format, dir: tools.dir}
			normalSource := filepath.Join(dir, "normal."+format+".m4a")
			copyFileForTest(t, valid, normalSource)
			normalTarget := filepath.Join(dir, "normal-target."+format)
			normalProof, normalRepair, err := export.convertWithPolicy(context.Background(), normalSource, normalTarget, runtimeconfig.AudioIntegrityCompatible)
			if err != nil || normalRepair != nil || export.validate(context.Background(), normalTarget) != nil {
				t.Fatalf("normal %s conversion = repair %+v err %v", format, normalRepair, err)
			}
			if format == QualityFLAC {
				if err := export.validateConverted(context.Background(), normalTarget, normalProof); err != nil {
					t.Fatalf("normal FLAC proof failed: %v", err)
				}
			}
			source := filepath.Join(dir, "source."+format+".m4a")
			copyFileForTest(t, corruptBase, source)
			target := filepath.Join(dir, "target."+format)
			proof, repair, err := export.convertWithPolicy(context.Background(), source, target, runtimeconfig.AudioIntegrityCompatible)
			if err != nil || repair == nil || !repair.RepairApplied || repair.RepairedFrameCount != 1 || repair.OriginalDecodedSamples != int64(samples-4096) || repair.FinalDecodedSamples != int64(samples) {
				t.Fatalf("compatible %s conversion = proof %+v repair %+v err %v", format, proof, repair, err)
			}
			if err := validateMediaOutputWithTools(context.Background(), source, "publish", tools); err != nil {
				t.Fatalf("pre-transcode repaired source invalid: %v", err)
			}
			if err := export.validate(context.Background(), target); err != nil {
				t.Fatalf("converted %s invalid: %v", format, err)
			}
			if format == QualityFLAC {
				if proof.expectedSamples != int64(samples) {
					t.Fatalf("FLAC expected samples = %d", proof.expectedSamples)
				}
				if err := export.validateConverted(context.Background(), target, proof); err != nil {
					t.Fatalf("FLAC PCM proof failed: %v", err)
				}
				info, err := export.probe(context.Background(), target)
				if err != nil || info.Rate != "48000" || info.Bits != "24" || info.Channels != 2 {
					t.Fatalf("FLAC properties changed: %+v err=%v", info, err)
				}
			}
		})
		t.Run(format+"-strict", func(t *testing.T) {
			export := audioExport{format: format, dir: tools.dir}
			source := filepath.Join(dir, "strict."+format+".m4a")
			copyFileForTest(t, corruptBase, source)
			before := mustReadFile(t, source)
			target := filepath.Join(dir, "strict-target."+format)
			_, repair, err := export.convertWithPolicy(context.Background(), source, target, runtimeconfig.AudioIntegrityStrictLossless)
			failure := audioIntegrityDiagnosticFrom(err)
			if err == nil || repair != nil || failure == nil || failure.IntegrityPolicy != runtimeconfig.AudioIntegrityStrictLossless || failure.RepairApplied || failure.InvalidFrameCount != 1 || !bytes.Equal(before, mustReadFile(t, source)) {
				t.Fatalf("strict %s conversion = repair %+v diag %+v err %v", format, repair, failure, err)
			}
			if _, statErr := os.Stat(target); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("strict %s conversion created target: %v", format, statErr)
			}
		})
	}
}

func TestPCMDigestErrorClassification(t *testing.T) {
	const expectedSamples = int64(16384)
	const exactBytes = int64(expectedSamples) * 2 * 4
	const expectedHash = "expected"
	for _, tc := range []struct {
		name      string
		result    pcmDigestResult
		decoded   int64
		expected  string
		wantError string
	}{
		{"exit-error", pcmDigestResult{bytes: exactBytes, digest: expectedHash, exitErr: errors.New("exit status 1")}, expectedSamples, expectedHash, "flac_decode_failed"},
		{"exit-error-other-code", pcmDigestResult{bytes: exactBytes, digest: expectedHash, exitErr: errors.New("exit status 137")}, expectedSamples, expectedHash, "flac_decode_failed"},
		{"reported-decoder-error", pcmDigestResult{bytes: exactBytes, digest: expectedHash, decoderError: true}, expectedSamples, expectedHash, "flac_decode_failed"},
		{"short-pcm-without-error", pcmDigestResult{bytes: 12288 * 2 * 4, digest: "short"}, 12288, expectedHash, "decoded_sample_count_mismatch"},
		{"zero-pcm-without-error", pcmDigestResult{}, 0, expectedHash, "decoded_sample_count_mismatch"},
		{"pcm-hash-mismatch", pcmDigestResult{bytes: exactBytes, digest: "different"}, expectedSamples, expectedHash, "pcm_mismatch"},
		{"complete-match", pcmDigestResult{bytes: exactBytes, digest: expectedHash}, expectedSamples, expectedHash, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := classifyPCMDigest(tc.result, tc.decoded, expectedSamples, tc.expected); got != tc.wantError {
				t.Fatalf("classification = %q, want %q", got, tc.wantError)
			}
		})
	}
}

func TestConfiguredAudioIntegrityPolicyCompatibilityDefault(t *testing.T) {
	previous := Config
	t.Cleanup(func() { Config = previous })
	Config.AudioIntegrityPolicy = ""
	if got := configuredAudioIntegrityPolicy(); got != runtimeconfig.AudioIntegrityCompatible {
		t.Fatalf("empty legacy config policy = %q", got)
	}
	Config.AudioIntegrityPolicy = runtimeconfig.AudioIntegrityStrictLossless
	if got := configuredAudioIntegrityPolicy(); got != runtimeconfig.AudioIntegrityStrictLossless {
		t.Fatalf("strict config policy = %q", got)
	}
}

func TestALACCompatibilityRepairLocalFixture(t *testing.T) {
	fixture := os.Getenv("AMDL_ALAC_REPAIR_FIXTURE")
	if fixture == "" {
		t.Skip("local media fixture not requested")
	}
	tools := audioTestTools(t)
	original, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatal(err)
	}
	originalHash := sha256.Sum256(original)
	dir := t.TempDir()
	repairedPath := filepath.Join(dir, "repaired.m4a")
	if err := os.WriteFile(repairedPath, original, 0o600); err != nil {
		t.Fatal(err)
	}
	ranges := fixturePacketRanges(t, tools, repairedPath)
	repairStart := time.Now()
	diagnostic, err := processALACFileWithTools(context.Background(), &tools, repairedPath, runtimeconfig.AudioIntegrityCompatible, "publish", true)
	repairElapsed := time.Since(repairStart)
	if err != nil || diagnostic == nil || !diagnostic.RepairApplied || !diagnostic.PostRepairValidated || diagnostic.RepairType != audioIntegrityRepairEscapeEnd || diagnostic.InvalidFrameCount <= 0 || diagnostic.RepairedFrameCount != diagnostic.InvalidFrameCount || diagnostic.PotentiallyAffectedSamples < diagnostic.RepairedFrameCount || diagnostic.OriginalDecodedSamples >= diagnostic.ExpectedSamples || diagnostic.FinalDecodedSamples != diagnostic.ExpectedSamples || diagnostic.DecodedSamples != diagnostic.ExpectedSamples || diagnostic.ValidationError != "" {
		t.Fatalf("local repair diagnostic = %+v err=%v", diagnostic, err)
	}
	post, result, found, err := inspectALACWithTools(context.Background(), tools, repairedPath, "publish", true)
	if err != nil || !found || post == nil || result.expectedSamples != result.decodedSamples || result.expectedSamples != diagnostic.ExpectedSamples || result.codec != QualityALAC || result.bitDepth != diagnostic.BitDepth || result.channels != diagnostic.Channels || result.sampleRate != diagnostic.SampleRate {
		t.Fatalf("local repaired validation = %+v diag=%+v err=%v", result, diagnostic, err)
	}
	// Strict mode detects at least the decoder-reported anomalies with the original
	// frame count and location while the reference fixture remains byte-identical.
	strictPath := filepath.Join(dir, "strict.m4a")
	if err := os.WriteFile(strictPath, original, 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = processALACFileWithTools(context.Background(), &tools, strictPath, runtimeconfig.AudioIntegrityStrictLossless, "publish", true)
	strict := audioIntegrityDiagnosticFrom(err)
	if err == nil || strict == nil || strict.IntegrityPolicy != runtimeconfig.AudioIntegrityStrictLossless || strict.RepairApplied || strict.InvalidFrameCount != diagnostic.InvalidFrameCount || strict.FirstInvalidFrame != diagnostic.FirstInvalidFrame || strict.FirstInvalidTimeMs != diagnostic.FirstInvalidTimeMs || !bytes.Equal(original, mustReadFile(t, strictPath)) {
		t.Fatalf("local strict diagnostic = %+v err=%v", strict, err)
	}
	// Compatible repair changes only the END/padding bits of recorded anomalies.
	repairedRaw := mustReadFile(t, repairedPath)
	changed := 0
	for _, packet := range ranges {
		start, end := int(packet.Pos), int(packet.Pos+packet.Size)
		before, after := original[start:end], repairedRaw[start:end]
		if bytes.Equal(before, after) {
			continue
		}
		changed++
		if !bytes.Equal(before[:len(before)-2], after[:len(after)-2]) || !bytes.Equal(before[len(before)-4:], knownALACEscapeCorruptTail[:]) || !bytes.Equal(after[len(after)-4:], []byte{0x10, 0x60, 0x01, 0xc0}) {
			t.Fatal("local repair modified PCM bits or unexpected tail bytes")
		}
	}
	if changed != diagnostic.RepairedFrameCount {
		t.Fatalf("local changed frame count = %d, want %d", changed, diagnostic.RepairedFrameCount)
	}
	beforeIdempotent := mustReadFile(t, repairedPath)
	again, err := processALACFileWithTools(context.Background(), &tools, repairedPath, runtimeconfig.AudioIntegrityCompatible, "publish", true)
	if err != nil || again != nil || !bytes.Equal(beforeIdempotent, mustReadFile(t, repairedPath)) {
		t.Fatalf("local repair idempotency = %+v err=%v", again, err)
	}
	// FLAC conversion repairs the temporary source before invoking the encoder
	// and proves identical effective samples and PCM output.
	flacSource := filepath.Join(dir, "flac-source.m4a")
	if err := os.WriteFile(flacSource, original, 0o600); err != nil {
		t.Fatal(err)
	}
	flacPath := filepath.Join(dir, "repaired.flac")
	export := audioExport{format: QualityFLAC, dir: tools.dir}
	flacStart := time.Now()
	proof, conversionRepair, err := export.convertWithPolicy(context.Background(), flacSource, flacPath, runtimeconfig.AudioIntegrityCompatible)
	flacElapsed := time.Since(flacStart)
	if err != nil || conversionRepair == nil || !conversionRepair.RepairApplied || conversionRepair.RepairedFrameCount != diagnostic.RepairedFrameCount || proof.expectedSamples != diagnostic.ExpectedSamples {
		t.Fatalf("local FLAC conversion = proof %+v repair %+v err %v", proof, conversionRepair, err)
	}
	if err := export.validateConverted(context.Background(), flacPath, proof); err != nil {
		t.Fatalf("local FLAC PCM verification failed: %v", err)
	}
	info, err := export.probe(context.Background(), flacPath)
	if err != nil || info.Codec != QualityFLAC || info.Rate != strconv.Itoa(diagnostic.SampleRate) || info.Bits != strconv.Itoa(diagnostic.BitDepth) || info.Channels != diagnostic.Channels {
		t.Fatalf("local FLAC properties = %+v err=%v", info, err)
	}
	if current, err := os.ReadFile(fixture); err != nil || sha256.Sum256(current) != originalHash {
		t.Fatal("local fixture source changed")
	}
	t.Logf("repair=%+v expected=%d originalDecoded=%d finalDecoded=%d flacProofSamples=%d repairMs=%d flacConvertMs=%d", *diagnostic, diagnostic.ExpectedSamples, diagnostic.OriginalDecodedSamples, diagnostic.FinalDecodedSamples, proof.expectedSamples, repairElapsed.Milliseconds(), flacElapsed.Milliseconds())
}

func BenchmarkAudioIntegrityValidation(b *testing.B) {
	fixture := os.Getenv("AMDL_ALAC_BENCH_FIXTURE")
	if fixture == "" {
		b.Skip("set AMDL_ALAC_BENCH_FIXTURE to a synthetic ALAC file")
	}
	toolsDir, err := filepath.Abs(filepath.Join("..", "electron", "bin", "audio-tools"))
	if err != nil {
		b.Fatal(err)
	}
	tools := audioTools{dir: toolsDir}
	if info, err := os.Stat(filepath.Join(tools.dir, "ffprobe.exe")); err != nil || !info.Mode().IsRegular() {
		b.Skip("bundled Windows audio tools are not staged")
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := validateMediaOutputWithTools(context.Background(), fixture, "publish", tools); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkMediaContainerValidation(b *testing.B) {
	fixture := os.Getenv("AMDL_ALAC_BENCH_FIXTURE")
	if fixture == "" {
		b.Skip("set AMDL_ALAC_BENCH_FIXTURE to a synthetic ALAC file")
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := validateMediaContainerPath(fixture); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkAudioIntegrityValidationConcurrent3(b *testing.B) {
	fixture := os.Getenv("AMDL_ALAC_BENCH_FIXTURE")
	if fixture == "" {
		b.Skip("set AMDL_ALAC_BENCH_FIXTURE to a synthetic ALAC file")
	}
	toolsDir, err := filepath.Abs(filepath.Join("..", "electron", "bin", "audio-tools"))
	if err != nil {
		b.Fatal(err)
	}
	tools := audioTools{dir: toolsDir}
	if info, err := os.Stat(filepath.Join(tools.dir, "ffprobe.exe")); err != nil || !info.Mode().IsRegular() {
		b.Skip("bundled Windows audio tools are not staged")
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		errorsCh := make(chan error, 3)
		var wait sync.WaitGroup
		for worker := 0; worker < 3; worker++ {
			wait.Add(1)
			go func() {
				defer wait.Done()
				errorsCh <- validateMediaOutputWithTools(context.Background(), fixture, "publish", tools)
			}()
		}
		wait.Wait()
		close(errorsCh)
		for err := range errorsCh {
			if err != nil {
				b.Fatal(err)
			}
		}
	}
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N*3), "ns/file")
}

func BenchmarkKnownEscapeTailScan(b *testing.B) {
	fixture := os.Getenv("AMDL_ALAC_BENCH_FIXTURE")
	if fixture == "" {
		b.Skip("set AMDL_ALAC_BENCH_FIXTURE to a synthetic ALAC file")
	}
	toolsDir, err := filepath.Abs(filepath.Join("..", "electron", "bin", "audio-tools"))
	if err != nil {
		b.Fatal(err)
	}
	tools := audioTools{dir: toolsDir}
	timeline, err := inspectALACTimeline(context.Background(), tools, fixture, "conversion_source")
	if err != nil {
		b.Fatal(err)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if scanKnownALACEscapeCandidates(fixture, timeline) {
			b.Fatal("valid fixture unexpectedly matched known corruption")
		}
	}
}
