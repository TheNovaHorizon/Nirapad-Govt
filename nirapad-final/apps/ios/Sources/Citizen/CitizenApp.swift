import SwiftUI

@MainActor
struct CitizenRootView: View {
    var body: some View {
        NavigationStack {
            ContentUnavailableView(
                "Citizen services are not connected",
                systemImage: "person.crop.circle.badge.questionmark",
                description: Text("Reports and recommendations require the governed API.")
            )
            .navigationTitle("NIRAPAD Citizen")
        }
    }
}

