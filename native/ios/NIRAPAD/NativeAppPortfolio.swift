import SwiftUI

struct NativeCitizenApp: View {
    var body: some View {
        TabView {
            WebContainer(route: "/citizen/")
                .tabItem {
                    Label(NSLocalizedString("citizen_app", comment: "Citizen app"), systemImage: "person.crop.circle")
                }
        }
        .tint(.accentColor)
    }
}

struct NativeFieldApp: View {
    var body: some View {
        TabView {
            WebContainer(route: "/field/")
                .tabItem {
                    Label(NSLocalizedString("field_app", comment: "Field app"), systemImage: "square.and.pencil")
                }
                .accessibilityLabel("NIRAPAD Field")

            WebContainer(route: "/control-room/")
                .tabItem {
                    Label(NSLocalizedString("operations_app", comment: "Operations app"), systemImage: "shield.checkered")
                }
                .accessibilityLabel("NIRAPAD Operations")
        }
        .tint(.accentColor)
    }
}

struct NativeAppPortfolio: View {
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        TabView {
            WebContainer(route: "/field/")
                .tabItem {
                    Label(NSLocalizedString("field_app", comment: "Field app"), systemImage: "square.and.pencil")
                }
                .accessibilityLabel("NIRAPAD Field")

            WebContainer(route: "/citizen/")
                .tabItem {
                    Label(NSLocalizedString("citizen_app", comment: "Citizen app"), systemImage: "person.crop.circle")
                }
                .accessibilityLabel("NIRAPAD Citizen")

            WebContainer(route: "/control-room/")
                .tabItem {
                    Label(NSLocalizedString("operations_app", comment: "Operations app"), systemImage: "shield.checkered")
                }
                .accessibilityLabel("NIRAPAD Operations")
        }
        .tint(.accentColor)
    }
}
