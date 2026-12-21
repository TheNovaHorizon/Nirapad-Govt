import SwiftUI

@main
struct NirapadFieldApp: App {
    var body: some Scene {
        WindowGroup {
            FieldRootView()
        }
    }
}

@MainActor
struct FieldRootView: View {
    var body: some View {
        NavigationStack {
            ContentUnavailableView(
                "Field capture is not connected",
                systemImage: "externaldrive.badge.questionmark",
                description: Text("Offline encrypted capture and governed sync are still being ported.")
            )
            .navigationTitle("NIRAPAD Field")
        }
    }
}

