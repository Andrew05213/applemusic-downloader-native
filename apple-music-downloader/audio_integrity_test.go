package main

import (
	"bytes"
	"context"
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
		if spec.bitDepth != 24 {
			t.Fatal("uncompressed ALAC regression fixtures must be 24-bit")
		}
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
	if diagnostic := audioIntegrityDiagnosticFrom(err); diagnostic == nil || diagnostic.ValidationError != "flac_decode_failed" {
		t.Fatalf("converted FLAC corruption diagnostic = %v %+v", err, diagnostic)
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
	if code != "validation_failed" || message != "音频完整性校验失败，02:05 附近存在异常音频帧。" {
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
	}
	item := JobItemInput{
		SourceID: "7", Status: JobItemStatusFailed, ErrorCode: "validation_failed",
		ErrorMessage: "音频完整性校验失败，02:05 附近存在异常音频帧。", AudioIntegrity: diagnostic,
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
