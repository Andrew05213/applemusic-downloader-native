package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

type audioExportKey struct{}

// Formatting tokens describe the exported file, not the ALAC intermediate.
func exportLabels(ctx context.Context, codec, quality string) (string, string) {
	export, ok := ctx.Value(audioExportKey{}).(audioExport)
	if !ok {
		return codec, quality
	}
	if export.format == QualityMP3 {
		return "MP3", "320 kbps"
	}
	return "FLAC", strings.Replace(quality, "ALAC", "FLAC", 1)
}

type audioTools struct{ dir string }

type audioExport struct{ format, dir string }

type audioConversionProof struct {
	format          string
	expectedSamples int64
	pcmHash         string
	rate            string
	bits            string
	channels        int
}
type audioStream struct {
	Codec    string `json:"codec_name"`
	Rate     string `json:"sample_rate"`
	Bits     string `json:"bits_per_raw_sample"`
	Channels int    `json:"channels"`
	BitRate  string `json:"bit_rate"`
}

var (
	errAudioTools   = &downloadStageError{"conversion_tools_missing", "内置音频工具缺失，请重新安装下载器，无需配置 PATH。"}
	errAudioSource  = &downloadStageError{"conversion_source_invalid", "无法确认输入为完整可读的 ALAC，不会改用有损音源。"}
	errAudioConvert = &downloadStageError{"conversion_failed", "内置工具转码失败，目标文件未替换。"}
	errAudioFormat  = &downloadStageError{"conversion_format_invalid", "转换结果未通过音频格式校验，目标文件未替换。"}
)

func bundledAudioExport(format string) (audioExport, error) {
	exe, err := os.Executable()
	if err != nil {
		return audioExport{}, errAudioTools
	}
	return audioExportBeside(exe, format)
}

func bundledAudioTools() (audioTools, error) {
	exe, err := os.Executable()
	if err != nil {
		return audioTools{}, errAudioTools
	}
	return audioToolsBeside(exe)
}

func audioToolsBeside(exe string) (audioTools, error) {
	if !filepath.IsAbs(exe) {
		return audioTools{}, errAudioTools
	}
	t := audioTools{filepath.Join(filepath.Dir(exe), "audio-tools")}
	for _, name := range []string{"ffmpeg.exe", "ffprobe.exe"} {
		st, err := os.Lstat(filepath.Join(t.dir, name))
		if err != nil || !st.Mode().IsRegular() || st.Size() == 0 {
			return audioTools{}, errAudioTools
		}
	}
	return t, nil
}

func audioExportBeside(exe, format string) (audioExport, error) {
	if !filepath.IsAbs(exe) || (format != QualityFLAC && format != QualityMP3) {
		return audioExport{}, errAudioTools
	}
	tools, err := audioToolsBeside(exe)
	if err != nil {
		return audioExport{}, err
	}
	return audioExport{format, tools.dir}, nil
}

func (t audioTools) command(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, filepath.Join(t.dir, name), args...)
	cmd.Dir = t.dir
	// Do not pass account tokens, FFREPORT or user-controlled codec settings.
	cmd.Env = []string{}
	hideAudioTool(cmd)
	return cmd
}

func (t audioExport) command(ctx context.Context, name string, args ...string) *exec.Cmd {
	return audioTools{t.dir}.command(ctx, name, args...)
}

func (t audioExport) probe(ctx context.Context, file string) (audioStream, error) {
	input, err := filepath.Abs(file)
	if err != nil {
		return audioStream{}, err
	}
	out, err := t.command(ctx, "ffprobe.exe", "-v", "error", "-protocol_whitelist", "file", "-select_streams", "a:0", "-show_entries", "stream=codec_name,sample_rate,bits_per_raw_sample,channels,bit_rate", "-of", "json", input).Output()
	if ctx.Err() != nil {
		return audioStream{}, ctx.Err()
	}
	var data struct {
		Streams []audioStream `json:"streams"`
	}
	if err != nil || json.Unmarshal(out, &data) != nil || len(data.Streams) != 1 {
		return audioStream{}, errAudioFormat
	}
	s := data.Streams[0]
	rate, _ := strconv.Atoi(s.Rate)
	if rate <= 0 || s.Channels <= 0 {
		return audioStream{}, errAudioFormat
	}
	return s, nil
}
func (t audioExport) validate(ctx context.Context, file string) error {
	s, err := t.probe(ctx, file)
	if err != nil {
		return err
	}
	if s.Codec != t.format || (s.Codec == QualityMP3 && s.BitRate != "320000") {
		return errAudioFormat
	}
	if t.format == QualityFLAC {
		f, err := os.Open(file)
		if err != nil {
			return errAudioFormat
		}
		total, sizeErr := declaredExportSize(f, QualityFLAC)
		closeErr := f.Close()
		if sizeErr != nil || closeErr != nil || total <= 0 {
			return errAudioFormat
		}
		rate, _ := strconv.Atoi(s.Rate)
		bits, _ := strconv.Atoi(s.Bits)
		_, err = inspectAudioIntegrity(ctx, audioTools{t.dir}, file, audioInspectionExpectation{
			stage: "conversion_output", codec: QualityFLAC, sampleRate: rate, bitDepth: bits,
			channels: s.Channels, declaredMediaSamples: total, decode: true,
		})
		return err
	}
	return t.validatePayload(ctx, file, s.Channels)
}

func parseHashOutput(output string) (string, bool) {
	for _, line := range strings.Split(output, "\n") {
		line = strings.TrimSpace(line)
		value, ok := strings.CutPrefix(line, "SHA256=")
		if !ok || len(value) != 64 {
			continue
		}
		for _, character := range value {
			if !((character >= '0' && character <= '9') || (character >= 'a' && character <= 'f') || (character >= 'A' && character <= 'F')) {
				ok = false
				break
			}
		}
		if ok {
			return strings.ToLower(value), true
		}
	}
	return "", false
}

func (t audioExport) conversionFailure(ctx context.Context, src string) error {
	err := validateMediaOutputWithTools(ctx, src, "conversion_source", audioTools{t.dir})
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if diagnostic := audioIntegrityDiagnosticFrom(err); diagnostic != nil {
		return err
	}
	return errAudioConvert
}

func (t audioExport) convert(ctx context.Context, src, dst string) error {
	_, err := t.convertWithProof(ctx, src, dst)
	return err
}

func (t audioExport) convertWithProof(ctx context.Context, src, dst string) (audioConversionProof, error) {
	src, err := filepath.Abs(src)
	if err != nil {
		return audioConversionProof{}, err
	}
	dst, err = filepath.Abs(dst)
	if err != nil {
		return audioConversionProof{}, err
	}
	source, err := t.probe(ctx, src)
	if ctx.Err() != nil {
		return audioConversionProof{}, ctx.Err()
	}
	if err != nil || source.Codec != QualityALAC {
		return audioConversionProof{}, errAudioSource
	}
	args := []string{"-nostdin", "-hide_banner", "-v", "error", "-xerror", "-err_detect", "explode", "-y", "-protocol_whitelist", "file", "-f", "mov", "-i", src, "-map", "0:a:0", "-map", "0:v?", "-map_metadata", "0", "-c:v", "copy"}
	var timeline audioInspectionResult
	if t.format == QualityFLAC {
		if bits, _ := strconv.Atoi(source.Bits); bits < 4 || bits > 32 {
			return audioConversionProof{}, errAudioSource
		}
		timeline, err = inspectALACTimeline(ctx, audioTools{t.dir}, src, "conversion_source")
		if err != nil {
			if ctx.Err() != nil {
				return audioConversionProof{}, ctx.Err()
			}
			if audioIntegrityDiagnosticFrom(err) != nil {
				return audioConversionProof{}, err
			}
			return audioConversionProof{}, errAudioSource
		}
	}
	return t.convertPrepared(ctx, src, dst, source, args, timeline)
}

func (t audioExport) convertWithPolicy(ctx context.Context, src, dst, policy string) (audioConversionProof, *audioIntegrityDiagnostic, error) {
	src, err := filepath.Abs(src)
	if err != nil {
		return audioConversionProof{}, nil, err
	}
	dst, err = filepath.Abs(dst)
	if err != nil {
		return audioConversionProof{}, nil, err
	}
	source, err := t.probe(ctx, src)
	if ctx.Err() != nil {
		return audioConversionProof{}, nil, ctx.Err()
	}
	if err != nil || source.Codec != QualityALAC {
		return audioConversionProof{}, nil, errAudioSource
	}
	if t.format == QualityFLAC {
		if bits, _ := strconv.Atoi(source.Bits); bits < 4 || bits > 32 {
			return audioConversionProof{}, nil, errAudioSource
		}
	}
	tools := audioTools{t.dir}
	timeline, err := inspectALACTimeline(ctx, tools, src, "conversion_source")
	if err != nil {
		if ctx.Err() != nil {
			return audioConversionProof{}, nil, ctx.Err()
		}
		if audioIntegrityDiagnosticFrom(err) != nil {
			return audioConversionProof{}, nil, withAudioIntegrityPolicy(err, policy)
		}
		return audioConversionProof{}, nil, errAudioSource
	}
	var applied *audioIntegrityDiagnostic
	if scanKnownALACEscapeCandidates(src, timeline) {
		repaired, repairErr := processALACFileWithTools(ctx, &tools, src, policy, "conversion_source", true)
		if repairErr != nil {
			if ctx.Err() != nil {
				return audioConversionProof{}, nil, ctx.Err()
			}
			return audioConversionProof{}, nil, withAudioIntegrityPolicy(repairErr, policy)
		}
		if repaired != nil && repaired.RepairApplied {
			applied = repaired
		}
	}
	args := []string{"-nostdin", "-hide_banner", "-v", "error", "-xerror", "-err_detect", "explode", "-y", "-protocol_whitelist", "file", "-f", "mov", "-i", src, "-map", "0:a:0", "-map", "0:v?", "-map_metadata", "0", "-c:v", "copy"}
	proof, err := t.convertPrepared(ctx, src, dst, source, args, timeline)
	if err != nil && recordPolicy(policy) {
		if diagnostic := audioIntegrityDiagnosticFrom(err); diagnostic != nil {
			err = withAudioIntegrityPolicy(err, policy)
		}
	}
	return proof, applied, err
}

func (t audioExport) convertPrepared(ctx context.Context, src, dst string, source audioStream, args []string, timeline audioInspectionResult) (audioConversionProof, error) {
	var proof audioConversionProof
	switch t.format {
	case QualityFLAC:
		args = append(args, "-c:a", "flac", "-bits_per_raw_sample", source.Bits, "-f", QualityFLAC, dst,
			"-map", "0:a:0", "-c:a", "pcm_s32le", "-f", "hash", "-hash", "sha256", "pipe:1")
		cmd := t.command(ctx, "ffmpeg.exe", args...)
		var stdout boundedAudioBuffer
		stdout.limit = 4096
		var stderr boundedAudioBuffer
		stderr.limit = 64 << 10
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		if err := cmd.Run(); err != nil {
			if ctx.Err() != nil {
				return proof, ctx.Err()
			}
			return proof, t.conversionFailure(ctx, src)
		}
		hash, ok := parseHashOutput(stdout.buf.String())
		if !ok || timeline.expectedSamples <= 0 {
			return proof, errAudioConvert
		}
		out, err := t.probe(ctx, dst)
		if err != nil {
			return proof, err
		}
		if out.Codec != QualityFLAC || out.Rate != source.Rate || out.Bits != source.Bits || out.Channels != source.Channels {
			return proof, errAudioFormat
		}
		f, err := os.Open(dst)
		if err != nil {
			return proof, errAudioFormat
		}
		declared, err := declaredExportSize(f, QualityFLAC)
		closeErr := f.Close()
		if err != nil || closeErr != nil || declared != timeline.expectedSamples {
			return proof, newAudioIntegrityError(audioIntegrityDiagnostic{
				Codec: QualityFLAC, SampleRate: parsePositiveInt(out.Rate), BitDepth: parsePositiveInt(out.Bits),
				Channels: out.Channels, ExpectedSamples: timeline.expectedSamples, DecodedSamples: declared,
				ValidationStage: "conversion_output", ValidationError: "sample_timeline_mismatch",
			})
		}
		return audioConversionProof{
			format: QualityFLAC, expectedSamples: timeline.expectedSamples, pcmHash: hash,
			rate: source.Rate, bits: source.Bits, channels: source.Channels,
		}, nil
	case QualityMP3:
		args = append(args, "-c:a", "libmp3lame", "-b:a", "320k")
		rate, _ := strconv.Atoi(source.Rate)
		// 320 kb/s requires MPEG-1 Layer III; keep supported source rates unchanged.
		if rate != 32000 && rate != 44100 && rate != 48000 {
			target := "48000"
			if rate < 32000 {
				target = "32000"
			} else if rate%44100 == 0 {
				target = "44100"
			}
			args = append(args, "-ar", target)
		}
		if source.Channels > 2 {
			args = append(args, "-ac", "2")
		}
		args = append(args, "-f", t.format, dst)
		if err := t.command(ctx, "ffmpeg.exe", args...).Run(); err != nil {
			if ctx.Err() != nil {
				return proof, ctx.Err()
			}
			return proof, t.conversionFailure(ctx, src)
		}
	default:
		return proof, errors.New("unsupported audio export")
	}
	out, err := t.probe(ctx, dst)
	if err != nil {
		return proof, err
	}
	if out.Codec != t.format || (t.format == QualityFLAC && (out.Rate != source.Rate || out.Bits != source.Bits || out.Channels != source.Channels)) || (t.format == QualityMP3 && out.BitRate != "320000") {
		return proof, errAudioFormat
	}
	if t.format == QualityMP3 {
		return audioConversionProof{format: QualityMP3}, nil
	}
	return proof, nil
}

func (t audioExport) validateConverted(ctx context.Context, file string, proof audioConversionProof) error {
	if proof.format != QualityFLAC || proof.pcmHash == "" {
		return t.validate(ctx, file)
	}
	s, err := t.probe(ctx, file)
	if err != nil {
		return err
	}
	if s.Codec != QualityFLAC || s.Rate != proof.rate || s.Bits != proof.bits || s.Channels != proof.channels {
		return errAudioFormat
	}
	f, err := os.Open(file)
	if err != nil {
		return errAudioFormat
	}
	declared, sizeErr := declaredExportSize(f, QualityFLAC)
	closeErr := f.Close()
	if sizeErr != nil || closeErr != nil || declared != proof.expectedSamples {
		return newAudioIntegrityError(audioIntegrityDiagnostic{
			Codec: QualityFLAC, SampleRate: parsePositiveInt(s.Rate), BitDepth: parsePositiveInt(s.Bits), Channels: s.Channels,
			ExpectedSamples: proof.expectedSamples, DecodedSamples: declared,
			ValidationStage: "conversion_output", ValidationError: "sample_timeline_mismatch",
		})
	}
	decoded, err := decodePCMDigest(ctx, audioTools{t.dir}, file, QualityFLAC, s.Channels)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil || decoded.exitErr != nil || decoded.decoderError || pcmSamples(decoded.bytes, s.Channels) != proof.expectedSamples || decoded.digest != proof.pcmHash {
		_, inspectionErr := inspectAudioIntegrity(ctx, audioTools{t.dir}, file, audioInspectionExpectation{
			stage: "conversion_output", codec: QualityFLAC, sampleRate: parsePositiveInt(s.Rate),
			bitDepth: parsePositiveInt(s.Bits), channels: s.Channels,
			declaredMediaSamples: proof.expectedSamples, decode: true,
		})
		inspection := audioIntegrityDiagnosticFrom(inspectionErr)
		classification := classifyPCMDigest(decoded, pcmSamples(decoded.bytes, s.Channels), proof.expectedSamples, proof.pcmHash)
		if err != nil && classification == "" {
			classification = "flac_decode_failed"
		}
		if inspection != nil && inspection.ValidationError == "flac_decode_failed" {
			return inspectionErr
		}
		if inspection != nil && classification == "decoded_sample_count_mismatch" && inspection.ValidationError == "decoded_sample_count_mismatch" {
			return inspectionErr
		}
		if classification == "" {
			classification = "flac_decode_failed"
		}
		decodedSamples := pcmSamples(decoded.bytes, s.Channels)
		invalidFrames := 0
		if classification == "flac_decode_failed" {
			invalidFrames = 1
		}
		return newAudioIntegrityError(audioIntegrityDiagnostic{
			Codec: QualityFLAC, SampleRate: parsePositiveInt(s.Rate), BitDepth: parsePositiveInt(s.Bits), Channels: s.Channels,
			ExpectedSamples: proof.expectedSamples, DecodedSamples: decodedSamples, InvalidFrameCount: invalidFrames,
			ValidationStage: "conversion_output", ValidationError: classification,
		})
	}
	return nil
}
