package runv2

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/Andrew05213/applemusic_downloader/internal/transfer"
	"github.com/Andrew05213/applemusic_downloader/utils/structs"
	"github.com/Eyevinn/mp4ff/mp4"
	"github.com/grafov/m3u8"
)

func transferFixture(t *testing.T) (bytes.Buffer, []*m3u8.MediaSegment) {
	t.Helper()
	init := mp4.CreateEmptyInit()
	init.AddEmptyTrack(48000, "audio", "eng")
	if err := init.Moov.Trak.SetAACDescriptor(2, 48000); err != nil {
		t.Fatal(err)
	}
	var input bytes.Buffer
	if err := init.Encode(&input); err != nil {
		t.Fatal(err)
	}
	var segments []*m3u8.MediaSegment
	for i := 0; i < 3; i++ {
		frag, err := mp4.CreateFragment(uint32(i+1), 1)
		if err != nil {
			t.Fatal(err)
		}
		frag.AddFullSample(mp4.FullSample{Sample: mp4.Sample{Dur: 1024, Size: 4}, Data: []byte{1, 2, 3, 4}})
		frag.Moof.Traf.Tfdt.SetBaseMediaDecodeTime(uint64(i * 1024))
		if err := frag.Encode(&input); err != nil {
			t.Fatal(err)
		}
		segments = append(segments, &m3u8.MediaSegment{URI: "fixture"})
	}
	return input, segments
}

func TestRunContextResumesInsideMediaBox(t *testing.T) {
	input, _ := transferFixture(t)
	data := input.Bytes()
	cut := len(data) - 2 // middle of the final synthetic four-byte sample
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/playlist.m3u8" {
			fmt.Fprint(w, "#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:4\n")
			for i := 0; i < 3; i++ {
				fmt.Fprintf(w, "#EXTINF:4,\n#EXT-X-BYTERANGE:32@%d\nmedia.mp4\n", i*32)
			}
			fmt.Fprint(w, "#EXT-X-ENDLIST\n")
			return
		}
		w.Header().Set("ETag", `"synthetic"`)
		if r.Header.Get("Range") == "" {
			w.Header().Set("Content-Length", fmt.Sprint(len(data)))
			w.Write(data[:cut])
			return
		}
		if r.Header.Get("Range") != fmt.Sprintf("bytes=%d-", cut) || r.Header.Get("If-Range") != `"synthetic"` {
			t.Error("unexpected resume request")
		}
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", cut, len(data)-1, len(data)))
		w.WriteHeader(http.StatusPartialContent)
		w.Write(data[cut:])
	}))
	defer server.Close()
	for _, memory := range []int{0, 1} {
		ctx, meter := transfer.WithMeter(context.Background())
		ctx = WithDecryptor(ctx, func(context.Context) (net.Conn, error) {
			a, b := net.Pipe()
			go func() { defer b.Close(); io.Copy(io.Discard, b) }()
			return a, nil
		})
		output := filepath.Join(t.TempDir(), "fixture.m4a")
		if err := RunContext(ctx, "123", server.URL+"/playlist.m3u8", output, structs.ConfigSet{MaxMemoryLimit: memory}); err != nil {
			t.Fatal(err)
		}
		got, err := os.ReadFile(output)
		if err != nil || !bytes.HasSuffix(got, []byte{1, 2, 3, 4}) {
			t.Fatalf("incomplete final sample: %v", err)
		}
		if _, err := mp4.DecodeFile(bytes.NewReader(got)); err != nil {
			t.Fatal(err)
		}
		if s := meter.Snapshot(); s == nil || s.Fragments != 3 || s.Resumes != 1 || s.ResumeOffset != int64(cut) || s.Requests != 0 {
			t.Fatalf("memory=%d metrics=%+v", memory, s)
		}
	}
}

func TestDownloadReportsActualProcessedFragments(t *testing.T) {
	input, segments := transferFixture(t)
	var last transfer.Snapshot
	ctx, stop := transfer.Start(context.Background(), func(value transfer.Snapshot) { last = value })
	defer stop()
	ctx, finish := transfer.BeginItem(ctx, "123")
	ctx, meter := transfer.WithMeter(ctx)
	defer finish()
	transfer.SetTotal(ctx, int64(input.Len()), false)
	reader, closeRead := transfer.Track(ctx, bytes.NewReader(input.Bytes()))
	defer closeRead()
	transfer.Phase(ctx, "decrypting")
	err := downloadAndDecryptFileContext(ctx, &bytes.Buffer{}, reader, filepath.Join(t.TempDir(), "out.m4a"), "123", segments, int64(input.Len()), structs.ConfigSet{MaxMemoryLimit: 1})
	if err != nil {
		t.Fatal(err)
	}
	stop()
	if s := meter.Snapshot(); s == nil || s.Fragments != 3 || s.Requests != 0 {
		t.Fatalf("fragment timing = %+v", s)
	}
	if !last.Valid() || len(last.Items) != 1 || last.Items[0].Bytes != int64(input.Len()) || last.Items[0].ProcessedBytes != int64(input.Len()) || last.Items[0].Progress != .99 {
		t.Fatalf("real fragment progress not reported: %+v", last)
	}
}

func TestDownloadNormalizesEveryFragmentAndFinalizesHeader(t *testing.T) {
	for _, memory := range []bool{false, true} {
		for _, offsetMode := range []int{0, 1, 2} {
			init := mp4.CreateEmptyInit()
			init.AddEmptyTrack(48000, "audio", "eng")
			if err := init.Moov.Trak.SetAACDescriptor(2, 48000); err != nil {
				t.Fatal(err)
			}
			init.Moov.Mvhd.Timescale = 1000
			s := init.Moov.Trak.Mdia.Minf.Stbl.Stsd
			s.AddChild(s.Children[0])
			var input bytes.Buffer
			if err := init.Encode(&input); err != nil {
				t.Fatal(err)
			}
			var segments []*m3u8.MediaSegment
			for i := 0; i < 3; i++ {
				frag, err := mp4.CreateFragment(uint32(i+1), 1)
				if err != nil {
					t.Fatal(err)
				}
				frag.AddFullSample(mp4.FullSample{Sample: mp4.Sample{Dur: 4096, Size: 4}, Data: []byte{byte(i), 2, 3, 4}})
				frag.Moof.Traf.Tfdt.SetBaseMediaDecodeTime(uint64(i * 4096))
				if i > 0 {
					frag.Moof.Traf.Tfhd.Flags |= 2
					frag.Moof.Traf.Tfhd.SampleDescriptionIndex = 2
				}
				if offsetMode > 0 {
					frag.Moof.Traf.Tfhd.Flags |= 1
					frag.Moof.Traf.Tfhd.BaseDataOffset = uint64(input.Len())
					if offsetMode == 2 {
						frag.Moof.Traf.Trun.Flags &^= mp4.TrunDataOffsetPresentFlag
						frag.Moof.Traf.Tfhd.BaseDataOffset = uint64(input.Len()) + frag.Moof.Size() + frag.Mdat.HeaderSize()
					}
				}
				if err := frag.Encode(&input); err != nil {
					t.Fatal(err)
				}
				segments = append(segments, &m3u8.MediaSegment{URI: "media.mp4"})
			}
			maxMemory := 0
			if memory {
				maxMemory = 8
			}
			output := filepath.Join(t.TempDir(), "out.m4a")
			if err := downloadAndDecryptFile(&bytes.Buffer{}, bytes.NewReader(input.Bytes()), output, "123", segments, int64(input.Len()), structs.ConfigSet{MaxMemoryLimit: maxMemory}); err != nil {
				t.Fatal(err)
			}
			file, err := os.Open(output)
			if err != nil {
				t.Fatal(err)
			}
			decoded, err := mp4.DecodeFile(file)
			file.Close()
			if err != nil {
				t.Fatal(err)
			}
			if decoded.Moov.Mvhd.Duration != 256 || decoded.Moov.Trak.Tkhd.Duration != 256 || decoded.Moov.Trak.Mdia.Mdhd.Duration != 12288 {
				t.Fatalf("bad duration memory=%v offsetMode=%v", memory, offsetMode)
			}
			n := 0
			for _, seg := range decoded.Segments {
				for _, frag := range seg.Fragments {
					samples, err := frag.GetFullSamples(decoded.Moov.Mvex.Trex)
					if err != nil {
						t.Fatal(err)
					}
					if len(samples) != 1 || !bytes.Equal(samples[0].Data, []byte{byte(n), 2, 3, 4}) || samples[0].DecodeTime != uint64(n*4096) {
						t.Fatalf("sample or offset changed memory=%v offsetMode=%v", memory, offsetMode)
					}
					if frag.Moof.Traf.Tfhd.HasSampleDescriptionIndex() && frag.Moof.Traf.Tfhd.SampleDescriptionIndex != 1 {
						t.Fatal("dangling reference")
					}
					n++
				}
			}
			if n != 3 {
				t.Fatal("missing fragments")
			}
		}
	}
}

func TestSyntheticALACFragmentRoundTripPreservesEveryPacket(t *testing.T) {
	tools, err := filepath.Abs(filepath.Join("..", "..", "..", "electron", "bin", "audio-tools"))
	if err != nil {
		t.Fatal(err)
	}
	ffmpeg := filepath.Join(tools, "ffmpeg.exe")
	ffprobe := filepath.Join(tools, "ffprobe.exe")
	for _, path := range []string{ffmpeg, ffprobe} {
		info, err := os.Stat(path)
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			t.Skip("bundled Windows audio tools are not staged")
		}
	}
	directory := t.TempDir()
	input := filepath.Join(directory, "fragmented.m4a")
	cmd := exec.Command(ffmpeg, "-nostdin", "-hide_banner", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.3", "-ac", "2", "-c:a", "alac", "-sample_fmt", "s32p", "-movflags", "frag_keyframe+empty_moov+default_base_moof", input)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("generate fragmented ALAC: %v: %s", err, output)
	}
	raw, err := os.ReadFile(input)
	if err != nil {
		t.Fatal(err)
	}
	reader := bytes.NewReader(raw)
	_, offset, err := ReadInitSegment(reader)
	if err != nil {
		t.Fatal(err)
	}
	var segments []*m3u8.MediaSegment
	for {
		fragment, next, err := ReadNextFragment(reader, offset)
		if err != nil {
			t.Fatal(err)
		}
		offset = next
		if fragment == nil {
			break
		}
		segments = append(segments, &m3u8.MediaSegment{URI: "synthetic"})
	}
	if len(segments) == 0 {
		t.Fatal("fixture has no ALAC fragments")
	}
	output := filepath.Join(directory, "finalized.m4a")
	if err := downloadAndDecryptFileContext(context.Background(), &bytes.Buffer{}, bytes.NewReader(raw), output, "synthetic", segments, int64(len(raw)), structs.ConfigSet{MaxMemoryLimit: 0}); err != nil {
		t.Fatal(err)
	}
	if got := alacPacketBytes(t, ffprobe, output); !bytes.Equal(got, alacPacketBytes(t, ffprobe, input)) {
		t.Fatal("fragment remux changed encoded ALAC packets")
	}
	decode := exec.Command(ffmpeg, "-nostdin", "-hide_banner", "-v", "error", "-xerror", "-err_detect", "explode", "-i", output, "-map", "0:a:0", "-f", "null", "-")
	if decoded, err := decode.CombinedOutput(); err != nil {
		t.Fatalf("finalized ALAC did not decode cleanly: %v: %s", err, decoded)
	}
	if current, err := os.ReadFile(input); err != nil || !bytes.Equal(current, raw) {
		t.Fatal("source fragment fixture changed")
	}
}

func alacPacketBytes(t *testing.T, ffprobe, path string) []byte {
	t.Helper()
	cmd := exec.Command(ffprobe, "-v", "error", "-select_streams", "a:0", "-show_packets", "-show_entries", "packet=pos,size", "-of", "json", path)
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("probe packets: %v", err)
	}
	var document struct {
		Packets []struct {
			Pos  string `json:"pos"`
			Size string `json:"size"`
		} `json:"packets"`
	}
	if err := json.Unmarshal(out, &document); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var joined []byte
	for _, packet := range document.Packets {
		pos, errPos := strconv.ParseInt(packet.Pos, 10, 64)
		size, errSize := strconv.ParseInt(packet.Size, 10, 64)
		if errPos != nil || errSize != nil || pos < 0 || size <= 0 || pos+size > int64(len(raw)) {
			t.Fatalf("invalid packet range %q/%q", packet.Pos, packet.Size)
		}
		joined = append(joined, raw[pos:pos+size]...)
	}
	if len(joined) == 0 {
		t.Fatal("fixture has no encoded packet bytes")
	}
	return joined
}

// Opt-in local acceptance test. The user fixture is an ALREADY DECRYPTED old
// output with a missing second description. Reconstruct the duplicate init
// entry to exercise the normal production pipeline; do not teach production
// code to guess how to repair an arbitrary invalid historical file.
// Neither this fixture nor any encoded samples are checked into the repository.
func TestDecryptedALACReferenceFixture(t *testing.T) {
	source := os.Getenv("AMDL_ALAC_TEST_FIXTURE")
	if source == "" {
		t.Skip("local media fixture not requested")
	}
	raw, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	originalHash := sha256.Sum256(raw)
	r := bytes.NewReader(raw)
	init, _, err := ReadInitSegment(r)
	if err != nil {
		t.Fatal(err)
	}
	stsd := init.Moov.Trak.Mdia.Minf.Stbl.Stsd
	if stsd.SampleCount != 1 || stsd.Children[0].Type() != "alac" {
		t.Fatal("expected known ALAC fixture")
	}
	stsd.AddChild(stsd.Children[0])
	var reconstructed bytes.Buffer
	if err := init.Encode(&reconstructed); err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(&reconstructed, r); err != nil {
		t.Fatal(err)
	}
	reader := bytes.NewReader(reconstructed.Bytes())
	_, offset, err := ReadInitSegment(reader)
	if err != nil {
		t.Fatal(err)
	}
	var segments []*m3u8.MediaSegment
	var payload bytes.Buffer
	for {
		frag, next, err := ReadNextFragment(reader, offset)
		if err != nil {
			t.Fatal(err)
		}
		offset = next
		if frag == nil {
			break
		}
		segments = append(segments, &m3u8.MediaSegment{URI: "local-fixture"})
		payload.Write(frag.Mdat.Data)
	}
	outDir := os.Getenv("AMDL_ALAC_TEST_OUTPUT")
	if outDir == "" {
		outDir = t.TempDir()
	}
	output := filepath.Join(outDir, "verified-alac.m4a")
	if _, err := os.Stat(output); !os.IsNotExist(err) {
		t.Fatal("output must be a fresh fixture path")
	}
	if err := downloadAndDecryptFile(&bytes.Buffer{}, bytes.NewReader(reconstructed.Bytes()), output, "fixture", segments, int64(reconstructed.Len()), structs.ConfigSet{MaxMemoryLimit: 0}); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(output)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := mp4.DecodeFile(f)
	f.Close()
	if err != nil {
		t.Fatal(err)
	}
	var after bytes.Buffer
	count := 0
	for _, seg := range decoded.Segments {
		for _, frag := range seg.Fragments {
			after.Write(frag.Mdat.Data)
			count++
		}
	}
	if count != len(segments) || sha256.Sum256(after.Bytes()) != sha256.Sum256(payload.Bytes()) {
		t.Fatal("audio payload changed")
	}
	if decoded.Moov.Mvhd.Duration == 0 || decoded.Moov.Trak.Tkhd.Duration == 0 || decoded.Moov.Trak.Mdia.Mdhd.Duration != 8974286 {
		t.Fatal("complete real sample duration missing")
	}
	unchanged, err := os.ReadFile(source)
	if err != nil || sha256.Sum256(unchanged) != originalHash {
		t.Fatal("source changed")
	}
	t.Logf("fragments=%d mediaDuration=%d/%d output=%s audioPayloadUnchanged=true sourceUnchanged=true", count, decoded.Moov.Trak.Mdia.Mdhd.Duration, decoded.Moov.Trak.Mdia.Mdhd.Timescale, output)
}
