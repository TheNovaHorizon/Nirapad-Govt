# iOS clients

Create separate Xcode app targets for Field, Citizen and Operations using the
SwiftUI entry points in `Sources/`. Generate UniFFI bindings from
`crates/mobile-core` during the iOS build; do not check generated key material
or local database content into source control. Add SQLCipher-backed GRDB and
MapLibre Native to the app targets before enabling offline data or map screens.

These are UI entry points only; authentication, protected local storage, sync
and data views are not yet connected.

