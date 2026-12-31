#import <AVFoundation/AVFoundation.h>
NS_ASSUME_NONNULL_BEGIN
@interface SignalMeter : NSObject
@property (nonatomic, readonly) float level;
- (void)observeItem:(AVPlayerItem *)item track:(AVAssetTrack *)track NS_SWIFT_NAME(observe(_:track:));
@end
NS_ASSUME_NONNULL_END
