#import "SignalMeter.h"
#import <MediaToolbox/MediaToolbox.h>
#import <stdatomic.h>
#import <math.h>

@implementation SignalMeter {
    _Atomic(float) _level;
    BOOL _floating;
}

- (float)level { return atomic_load_explicit(&_level, memory_order_relaxed); }

static void setup(MTAudioProcessingTapRef tap, void *client, void **storage) {
    *storage = (void *)CFRetain(client);
}
static void finish(MTAudioProcessingTapRef tap) {
    CFRelease(MTAudioProcessingTapGetStorage(tap));
}
static void prepare(MTAudioProcessingTapRef tap, CMItemCount frames, const AudioStreamBasicDescription *f) {
    SignalMeter *meter = (__bridge SignalMeter *)MTAudioProcessingTapGetStorage(tap);
    meter->_floating = f->mFormatID == kAudioFormatLinearPCM && (f->mFormatFlags & kAudioFormatFlagIsFloat) && f->mBitsPerChannel == 32;
}
static void unprepare(MTAudioProcessingTapRef tap) {}
static void process(MTAudioProcessingTapRef tap, CMItemCount requested, MTAudioProcessingTapFlags flags,
                    AudioBufferList *buffers, CMItemCount *provided, MTAudioProcessingTapFlags *outFlags) {
    *provided = 0;
    if (MTAudioProcessingTapGetSourceAudio(tap, requested, buffers, outFlags, NULL, provided) != noErr) return;
    SignalMeter *meter = (__bridge SignalMeter *)MTAudioProcessingTapGetStorage(tap);
    if (!meter->_floating || !buffers->mNumberBuffers || !*provided) return;
    const AudioBuffer b = buffers->mBuffers[0];
    const float *samples = b.mData;
    size_t n = MIN(b.mDataByteSize / sizeof(float), (size_t)*provided * b.mNumberChannels);
    if (!samples || !n) return;
    double sum = 0;
    for (size_t i = 0; i < n; ++i) sum += samples[i] * samples[i];
    atomic_store_explicit(&meter->_level, fmin(1, sqrt(sum / n) * 5), memory_order_relaxed);
}

// No output is rerouted. The render callback only reads PCM and publishes RMS.
- (void)observeItem:(AVPlayerItem *)item track:(AVAssetTrack *)track {
    MTAudioProcessingTapCallbacks callbacks = {kMTAudioProcessingTapCallbacksVersion_0,
        (__bridge void *)self, setup, finish, prepare, unprepare, process};
    MTAudioProcessingTapRef tap = NULL;
    if (MTAudioProcessingTapCreate(kCFAllocatorDefault, &callbacks,
                                  kMTAudioProcessingTapCreationFlag_PreEffects, &tap) != noErr) return;
    AVMutableAudioMixInputParameters *input = [AVMutableAudioMixInputParameters audioMixInputParametersWithTrack:track];
    input.audioTapProcessor = tap;
    CFRelease(tap);
    AVMutableAudioMix *mix = [AVMutableAudioMix audioMix];
    mix.inputParameters = @[input];
    item.audioMix = mix;
}
@end
