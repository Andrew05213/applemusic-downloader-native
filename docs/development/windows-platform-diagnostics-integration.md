# Windows x64 / ARM64 shared diagnostics integration checklist

This is a **diagnostics-only preparation**, not a merged product or a release candidate. The ARM64 branch is the review base; the main branch and wrapper repository are unchanged.

## Fixed review baseline

| Ref | Commit |
| --- | --- |
| main | `0bd54fbbfa50931e2f4fa16032d9aaeeaca0d89c` |
| ARM64 PR #49 | `016eb9bc84735ac75e482289fff9bad992568268` |
| Diagnostics PR #48 | `8a0ac5cdb214f8c72744ae7fe7675aeea0502a18` |
| Glass preview | `f6e4337ee7357ba04ec157d7c41e52ca52ddeb2f` |

All share the main baseline. The only overlapping file between #48 and #49 is `electron/native-diagnostics.js`. The platform metadata hunks in #49 and the fixed-code journal-storage/collection/export hunks in #48 are disjoint. The preparation preserves both sets of hunks. It does not port #48's application entry-point or service changes, or merge #48/#49. Glass has no changed-file intersection with either at the pinned refs. An updated comparison remains necessary if any head moves.

## Platform contract

- Windows x64 (amd64) and Windows ARM64 are different targets, with a shared presentation/diagnostic layer. 32-bit Windows x86 is not an established target.
- The version-lock metadata at the ARM64 review base records different existing wrapper pins: x64 `work` at `ce4f10cbd1f9c926b8dd9b8a1719be1c8e182a88`, ARM64 `windows-arm64` at `a557c75126289fa43360167b889e58bb79c3eb8d`. Do not replace either pin in a UI or diagnostic change; this preparation makes **no** dependency/source-lock changes.
- The existing x64-only release guard, distribution gates, signature/rightsholder/corresponding-source review requirements and all runtime/functional code remain unchanged.

## Scope and acceptance

The standalone `test/electron/native-platform-diagnostics.test.js` uses the exact diagnostic module with a controlled in-memory storage fixture; it verifies the two platform metadata values, rejection of untrusted values, fixed storage-error details, rollback and cleanup on sync failure, and fixed collection status values. It does not start any application, operate on user files, read account data, access services or use media. The four targeted cases passed locally in this isolated fixture.

Existing CI evidence belongs only to the pinned branch commits, not this new head. This is a **draft** with GitHub Actions intentionally skipped via the documented `[skip ci]` commit marker on this preparation commit to avoid running a product build. CI is not claimed as passing. Do not merge/release on the basis of these fixture tests; any further integration requires an independent review of the remaining changes, the relevant generic dual-platform verification, and approval of the existing release gates.
