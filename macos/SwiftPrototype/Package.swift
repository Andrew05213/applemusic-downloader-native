// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "AMDLPrototype",
    platforms: [.macOS("15.0")],
    targets: [
        .target(name: "SignalMeter", linkerSettings: [.linkedFramework("MediaToolbox"), .linkedFramework("AVFoundation")]),
        .executableTarget(name: "AMDLPrototype", dependencies: ["SignalMeter"]),
        .testTarget(name: "AMDLPrototypeTests", dependencies: ["AMDLPrototype"])
    ]
)
