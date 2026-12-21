# iOS clients

The Citizen and Operations SwiftUI entry points connect to the governed API
using an HTTPS origin and an in-memory bearer session token. The Field entry
point is still a placeholder; offline field capture is not enabled on iOS.

Each source directory is intended to be a separate Xcode app target. This
workspace does not yet include an Xcode project or generated UniFFI bindings.
Before enabling field capture, add GRDB backed by SQLCipher, generate bindings
from `crates/mobile-core`, and use MapLibre Native for map screens. Do not
persist session tokens or local data in plaintext.
