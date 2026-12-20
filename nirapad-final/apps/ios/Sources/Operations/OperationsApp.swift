import SwiftUI

@MainActor
struct OperationsRootView: View {
    var body: some View {
        NavigationStack {
            ContentUnavailableView(
                "Operations are not connected",
                systemImage: "checkmark.shield",
                description: Text("Approval, audit and reporting flows are still being ported.")
            )
            .navigationTitle("NIRAPAD Operations")
        }
    }
}

