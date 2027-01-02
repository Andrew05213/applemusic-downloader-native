package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"

	runtimeconfig "github.com/Andrew05213/applemusic_downloader/internal/config"
)

// These are the four bytes observed at the end of the verified upstream
// anomaly. The signature is only a prefilter: repair additionally parses the
// complete ALAC verbatim-frame syntax, checks the declared sample count and
// payload boundary, and requires the remaining bytes to be END plus zero pad.
var knownALACEscapeCorruptTail = [4]byte{0x10, 0x60, 0x00, 0x00}

// Raw-data element order for 1..8 channel ALAC layouts.
var alacEscapeElementLayouts = [][]byte{
	{0},
	{1},
	{0, 1},
	{0, 1, 0},
	{0, 1, 1},
	{0, 1, 1, 0},
	{0, 1, 1, 0, 0},
	{0, 1, 1, 1, 0},
}

type alacBitReader struct {
	data []byte
	bit  int
}

func (r *alacBitReader) readBits(n int) (uint64, bool) {
	if n < 0 || n > 64 || r.bit > len(r.data)*8-n {
		return 0, false
	}
	var value uint64
	for i := 0; i < n; i++ {
		value = value<<1 | uint64((r.data[r.bit>>3]>>uint(7-(r.bit&7)))&1)
		r.bit++
	}
	return value, true
}

type alacEscapeClassification uint8

const (
	alacEscapeNotCandidate alacEscapeClassification = iota
	alacEscapeNormal
	alacEscapeKnownAnomaly
)

type alacEscapePCMSegment struct {
	startBit, endBit int
	sampleSize       int
}

type alacEscapeAnalysis struct {
	classification  alacEscapeClassification
	endBit          int
	paddingBits     int
	affectedSamples int
}

// analyzeALACEscapeFrame parses the ALAC element syntax from the decoder
// specification. It only classifies a fully verbatim frame; compressed or
// structurally ambiguous frames are left untouched.
func analyzeALACEscapeFrame(packet []byte, cfg alacCodecConfig, expectedSamples uint32) alacEscapeAnalysis {
	if len(packet) == 0 || cfg.Channels < 1 || cfg.Channels > uint8(len(alacEscapeElementLayouts)) || expectedSamples == 0 || !validALACDepth(int(cfg.BitDepth)) {
		return alacEscapeAnalysis{}
	}
	layout := alacEscapeElementLayouts[int(cfg.Channels)-1]
	reader := alacBitReader{data: packet}
	totalBits := len(packet) * 8
	instances := [2]uint64{}
	segments := make([]alacEscapePCMSegment, 0, len(layout))
	for _, elementType := range layout {
		tag, ok := reader.readBits(3)
		if !ok || tag != uint64(elementType) {
			return alacEscapeAnalysis{}
		}
		instance, ok := reader.readBits(4)
		if !ok || instance != instances[elementType] {
			return alacEscapeAnalysis{}
		}
		instances[elementType]++
		unused, ok := reader.readBits(12)
		if !ok || unused != 0 {
			return alacEscapeAnalysis{}
		}
		hasSize, ok := reader.readBits(1)
		if !ok {
			return alacEscapeAnalysis{}
		}
		extraBits, ok := reader.readBits(2)
		if !ok {
			return alacEscapeAnalysis{}
		}
		elementChannels := 1
		if elementType == 1 {
			elementChannels = 2
		}
		bps := int(cfg.BitDepth) - int(extraBits)*8 + elementChannels - 1
		if bps < 1 || bps > 32 {
			return alacEscapeAnalysis{}
		}
		verbatim, ok := reader.readBits(1)
		if !ok || verbatim != 1 {
			return alacEscapeAnalysis{}
		}
		var samples uint64
		if hasSize == 1 {
			samples, ok = reader.readBits(32)
			if !ok {
				return alacEscapeAnalysis{}
			}
		} else {
			samples = uint64(cfg.FrameLength)
		}
		if samples == 0 || samples > uint64(cfg.FrameLength) || samples != uint64(expectedSamples) {
			return alacEscapeAnalysis{}
		}
		pcmBits := samples * uint64(elementChannels) * uint64(cfg.BitDepth)
		if pcmBits > uint64(math.MaxInt-reader.bit-3) {
			return alacEscapeAnalysis{}
		}
		end := reader.bit + int(pcmBits)
		if end > totalBits-3 {
			return alacEscapeAnalysis{}
		}
		segments = append(segments, alacEscapePCMSegment{startBit: reader.bit, endBit: end, sampleSize: int(cfg.BitDepth)})
		reader.bit = end
	}
	paddingBits := (8 - ((reader.bit + 3) % 8)) % 8
	if reader.bit+3+paddingBits != totalBits {
		return alacEscapeAnalysis{}
	}
	endBit := reader.bit
	endTag, ok := reader.readBits(3)
	if !ok {
		return alacEscapeAnalysis{}
	}
	padding, ok := reader.readBits(paddingBits)
	if !ok {
		return alacEscapeAnalysis{}
	}
	if endTag == 7 && padding == 0 {
		return alacEscapeAnalysis{classification: alacEscapeNormal, endBit: endBit, paddingBits: paddingBits}
	}
	if len(packet) < len(knownALACEscapeCorruptTail) || !bytes.Equal(packet[len(packet)-len(knownALACEscapeCorruptTail):], knownALACEscapeCorruptTail[:]) {
		return alacEscapeAnalysis{}
	}
	if endTag != 0 || padding != 0 || totalBits-endBit > 32 || endBit < totalBits-32 {
		return alacEscapeAnalysis{}
	}
	overlapStart := totalBits - 32
	affected := 0
	for _, segment := range segments {
		start := segment.startBit
		if start < overlapStart {
			start = overlapStart
		}
		end := segment.endBit
		if end > endBit {
			end = endBit
		}
		if start >= end {
			continue
		}
		firstSlot := (start - segment.startBit) / segment.sampleSize
		lastSlot := (end - 1 - segment.startBit) / segment.sampleSize
		affected += lastSlot - firstSlot + 1
	}
	if affected <= 0 {
		return alacEscapeAnalysis{}
	}
	return alacEscapeAnalysis{classification: alacEscapeKnownAnomaly, endBit: endBit, paddingBits: paddingBits, affectedSamples: affected}
}

func setALACBit(buffer []byte, bitPosition int, value bool) {
	index := bitPosition >> 3
	mask := byte(1 << uint(7-(bitPosition&7)))
	if value {
		buffer[index] |= mask
	} else {
		buffer[index] &^= mask
	}
}

type alacEscapeRepairPatch struct {
	offset      int64
	replacement []byte
}

type alacEscapeRepairPlan struct {
	patches         []alacEscapeRepairPatch
	affectedSamples int
}

func planKnownALACEscapeRepair(file *os.File, length int64, declaration *alacMediaDeclaration, result audioInspectionResult, diagnostic audioIntegrityDiagnostic) (*alacEscapeRepairPlan, bool) {
	if file == nil || declaration == nil || declaration.repairConfig == nil || result.extraFrameBad != 0 || len(result.packets) == 0 {
		return nil, false
	}
	bad := make([]*inspectedAudioPacket, 0)
	for _, packet := range result.packets {
		if packet.bad {
			bad = append(bad, packet)
		}
	}
	if len(bad) == 0 || len(bad) != diagnostic.InvalidFrameCount {
		return nil, false
	}
	cfg := *declaration.repairConfig
	plan := &alacEscapeRepairPlan{patches: make([]alacEscapeRepairPatch, 0, len(bad))}
	for _, packet := range bad {
		if packet.seen || !packet.frameBad || packet.timelineBad || packet.offsetBad || !packet.validTimes || !packet.validRange || packet.skip != 0 || packet.discard != 0 || packet.duration <= 0 || packet.duration != packet.effective || uint64(packet.duration) > math.MaxUint32 || packet.pos < 0 || packet.size < int64(len(knownALACEscapeCorruptTail)) || packet.pos > length || packet.size > length-packet.pos {
			return nil, false
		}
		if uint64(packet.size) > uint64(math.MaxInt) {
			return nil, false
		}
		data := make([]byte, int(packet.size))
		if _, err := file.ReadAt(data, packet.pos); err != nil {
			return nil, false
		}
		analysis := analyzeALACEscapeFrame(data, cfg, uint32(packet.duration))
		if analysis.classification != alacEscapeKnownAnomaly {
			return nil, false
		}
		firstByte := analysis.endBit / 8
		if firstByte < 0 || firstByte >= len(data) {
			return nil, false
		}
		window := append([]byte(nil), data[firstByte:]...)
		bitBase := firstByte * 8
		for bit := 0; bit < 3; bit++ {
			setALACBit(window, analysis.endBit+bit-bitBase, true)
		}
		for bit := 0; bit < analysis.paddingBits; bit++ {
			setALACBit(window, analysis.endBit+3+bit-bitBase, false)
		}
		plan.patches = append(plan.patches, alacEscapeRepairPatch{offset: packet.pos + int64(firstByte), replacement: window})
		plan.affectedSamples += analysis.affectedSamples
	}
	return plan, len(plan.patches) > 0
}

func inspectALACWithTools(ctx context.Context, tools audioTools, path, stage string, decode bool) (*alacMediaDeclaration, audioInspectionResult, bool, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, audioInspectionResult{}, false, err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, audioInspectionResult{}, false, err
	}
	if !info.Mode().IsRegular() || info.Size() < 4096 {
		_ = file.Close()
		return nil, audioInspectionResult{}, false, errors.New("downloaded media is empty or corrupted")
	}
	if err := validateMediaContainer(file, info.Size()); err != nil {
		_ = file.Close()
		return nil, audioInspectionResult{}, false, err
	}
	declaration, found, declarationErr := inspectALACDeclaration(file, info.Size())
	closeErr := file.Close()
	if closeErr != nil {
		return nil, audioInspectionResult{}, false, closeErr
	}
	if declarationErr != nil {
		return nil, audioInspectionResult{}, true, declarationErr
	}
	if !found {
		return nil, audioInspectionResult{}, false, nil
	}
	result, err := inspectAudioIntegrity(ctx, tools, path, audioInspectionExpectation{
		stage: stage, codec: QualityALAC, sampleRate: declaration.sampleRate,
		bitDepth: declaration.bitDepth, channels: declaration.channels,
		declaredMediaSamples: int64(declaration.mediaDuration), declaredSampleCount: declaration.sampleCount,
		mdatSpans: declaration.mdatSpans, decode: decode,
	})
	result.declaration = declaration
	return declaration, result, true, err
}

func prepareIntegrityFailureDiagnostic(diagnostic audioIntegrityDiagnostic, policy string) audioIntegrityDiagnostic {
	if policy == runtimeconfig.AudioIntegrityCompatible || policy == runtimeconfig.AudioIntegrityStrictLossless {
		diagnostic.IntegrityPolicy = policy
	}
	if diagnostic.OriginalDecodedSamples == 0 {
		diagnostic.OriginalDecodedSamples = diagnostic.DecodedSamples
	}
	if diagnostic.FinalDecodedSamples == 0 {
		diagnostic.FinalDecodedSamples = diagnostic.DecodedSamples
	}
	return diagnostic
}

func repairKnownALACEscapePlan(ctx context.Context, tools audioTools, path string, plan *alacEscapeRepairPlan, initial audioIntegrityDiagnostic, policy string) (audioIntegrityDiagnostic, error) {
	source, err := os.Open(path)
	if err != nil {
		return audioIntegrityDiagnostic{}, err
	}
	info, err := source.Stat()
	if err != nil {
		_ = source.Close()
		return audioIntegrityDiagnostic{}, err
	}
	if !info.Mode().IsRegular() {
		_ = source.Close()
		return audioIntegrityDiagnostic{}, errors.New("media is not a regular file")
	}
	out, err := os.CreateTemp(filepath.Dir(path), ".amdl-repair-*")
	if err != nil {
		_ = source.Close()
		return audioIntegrityDiagnostic{}, err
	}
	temporaryPath := out.Name()
	closed := false
	defer func() {
		if !closed {
			_ = out.Close()
		}
		_ = os.Remove(temporaryPath)
	}()
	buffer := make([]byte, 256<<10)
	if _, err := io.CopyBuffer(out, io.NewSectionReader(source, 0, info.Size()), buffer); err != nil {
		_ = source.Close()
		return audioIntegrityDiagnostic{}, err
	}
	if err := source.Close(); err != nil {
		return audioIntegrityDiagnostic{}, err
	}
	for _, patch := range plan.patches {
		if _, err := out.WriteAt(patch.replacement, patch.offset); err != nil {
			return audioIntegrityDiagnostic{}, err
		}
	}
	if err := out.Chmod(info.Mode().Perm()); err != nil {
		return audioIntegrityDiagnostic{}, err
	}
	if err := out.Sync(); err != nil {
		return audioIntegrityDiagnostic{}, err
	}
	if err := out.Close(); err != nil {
		closed = true
		return audioIntegrityDiagnostic{}, err
	}
	closed = true
	postDeclaration, postResult, found, validationErr := inspectALACWithTools(ctx, tools, temporaryPath, "conversion_output", true)
	if validationErr != nil || !found || postDeclaration == nil {
		if ctx.Err() != nil {
			return audioIntegrityDiagnostic{}, ctx.Err()
		}
		return audioIntegrityDiagnostic{}, errors.New("repaired ALAC failed validation")
	}
	if postResult.expectedSamples != initial.ExpectedSamples || postResult.decodedSamples != postResult.expectedSamples {
		return audioIntegrityDiagnostic{}, errors.New("repaired ALAC has incomplete samples")
	}
	if err := renamePublishedFile(temporaryPath, path); err != nil {
		return audioIntegrityDiagnostic{}, err
	}
	repaired := prepareIntegrityFailureDiagnostic(initial, policy)
	repaired.DecodedSamples = postResult.decodedSamples
	repaired.ExpectedSamples = postResult.expectedSamples
	repaired.ValidationError = ""
	repaired.RepairApplied = true
	repaired.RepairType = audioIntegrityRepairEscapeEnd
	repaired.RepairedFrameCount = len(plan.patches)
	repaired.PotentiallyAffectedSamples = plan.affectedSamples
	repaired.OriginalDecodedSamples = initial.DecodedSamples
	repaired.FinalDecodedSamples = postResult.decodedSamples
	repaired.PostRepairValidated = true
	if repaired.ValidationStage == "" {
		repaired.ValidationStage = "publish"
	}
	return repaired, nil
}

func recordPolicy(policy string) bool {
	return policy == runtimeconfig.AudioIntegrityCompatible || policy == runtimeconfig.AudioIntegrityStrictLossless
}

// processALACFileWithTools validates ALAC payloads and, when allowRepair is
// true, applies only the verified escape-frame compatibility repair on the
// caller-owned temporary file. Existing user files must call it read-only.
func processALACFileWithTools(ctx context.Context, tools *audioTools, path, policy, stage string, allowRepair bool) (*audioIntegrityDiagnostic, error) {
	resolved := audioTools{}
	if tools != nil {
		resolved = *tools
	}
	// Load metadata first without requiring audio tools for non-ALAC media.
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() < 4096 {
		_ = file.Close()
		return nil, errors.New("downloaded media is empty or corrupted")
	}
	if err := validateMediaContainer(file, info.Size()); err != nil {
		_ = file.Close()
		return nil, err
	}
	declaration, found, declarationErr := inspectALACDeclaration(file, info.Size())
	closeErr := file.Close()
	if closeErr != nil {
		return nil, closeErr
	}
	if declarationErr != nil {
		diagnostic := prepareIntegrityFailureDiagnostic(audioIntegrityDiagnostic{ValidationStage: stage, ValidationError: "sample_table_mismatch"}, policy)
		return nil, newAudioIntegrityError(diagnostic)
	}
	if !found {
		return nil, nil
	}
	if tools == nil {
		resolved, err = bundledAudioTools()
		if err != nil {
			return nil, err
		}
	}
	result, inspectionErr := inspectAudioIntegrity(ctx, resolved, path, audioInspectionExpectation{
		stage: stage, codec: QualityALAC, sampleRate: declaration.sampleRate,
		bitDepth: declaration.bitDepth, channels: declaration.channels,
		declaredMediaSamples: int64(declaration.mediaDuration), declaredSampleCount: declaration.sampleCount,
		mdatSpans: declaration.mdatSpans, decode: true,
	})
	if inspectionErr == nil {
		return nil, nil
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if !recordPolicy(policy) && !allowRepair {
		return nil, inspectionErr
	}
	diagnosticValue := audioIntegrityDiagnosticFrom(inspectionErr)
	if diagnosticValue == nil {
		if recordPolicy(policy) {
			return nil, withAudioIntegrityPolicy(inspectionErr, policy)
		}
		return nil, inspectionErr
	}
	diagnostic := prepareIntegrityFailureDiagnostic(*diagnosticValue, policy)
	if allowRepair && diagnostic.ValidationError == "alac_decode_failed" {
		planFile, openErr := os.Open(path)
		if openErr == nil {
			plan, ok := planKnownALACEscapeRepair(planFile, info.Size(), declaration, result, diagnostic)
			if closeErr := planFile.Close(); closeErr != nil {
				ok = false
			}
			if ok {
				diagnostic.PotentiallyAffectedSamples = plan.affectedSamples
				if policy == runtimeconfig.AudioIntegrityCompatible {
					repaired, repairErr := repairKnownALACEscapePlan(ctx, resolved, path, plan, diagnostic, policy)
					if repairErr == nil {
						return &repaired, nil
					}
					if ctx.Err() != nil {
						return nil, ctx.Err()
					}
				}
			}
		}
	}
	return nil, &audioIntegrityError{diagnostic: *sanitizeAudioIntegrity(&diagnostic)}
}

func processALACFileContext(ctx context.Context, path, policy, stage string, allowRepair bool) (*audioIntegrityDiagnostic, error) {
	return processALACFileWithTools(ctx, nil, path, policy, stage, allowRepair)
}

func configuredAudioIntegrityPolicy() string {
	if Config.AudioIntegrityPolicy == runtimeconfig.AudioIntegrityStrictLossless {
		return runtimeconfig.AudioIntegrityStrictLossless
	}
	return runtimeconfig.AudioIntegrityCompatible
}

// scanKnownALACEscapeCandidates is a cheap preflight for conversion. It reads
// only the last four bytes of each packet until the known signature appears,
// then parses the complete candidate frame before deciding to run full repair.
func scanKnownALACEscapeCandidates(path string, timeline audioInspectionResult) bool {
	if timeline.declaration == nil || timeline.declaration.repairConfig == nil || len(timeline.packets) == 0 {
		return false
	}
	file, err := os.Open(path)
	if err != nil {
		return false
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	length := info.Size()
	cfg := *timeline.declaration.repairConfig
	var tail [4]byte
	for _, packet := range timeline.packets {
		if !packet.validRange || packet.skip != 0 || packet.discard != 0 || packet.duration <= 0 || uint64(packet.duration) > math.MaxUint32 || packet.pos < 0 || packet.size < int64(len(tail)) || packet.pos > length || packet.size > length-packet.pos {
			continue
		}
		if _, err := file.ReadAt(tail[:], packet.pos+packet.size-int64(len(tail))); err != nil || tail != knownALACEscapeCorruptTail {
			continue
		}
		if uint64(packet.size) > uint64(math.MaxInt) {
			continue
		}
		data := make([]byte, int(packet.size))
		if _, err := file.ReadAt(data, packet.pos); err != nil {
			continue
		}
		if analyzeALACEscapeFrame(data, cfg, uint32(packet.duration)).classification == alacEscapeKnownAnomaly {
			return true
		}
	}
	return false
}
