// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "AMDLPrototype",
    platforms: [.macOS("15.0")],
    targets: [
        .executableTarget(name: "AMDLPrototype"),
        .testTarget(name: "AMDLPrototypeTests", dependencies: ["AMDLPrototype"])
    ]
)
