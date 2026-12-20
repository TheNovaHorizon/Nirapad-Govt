import SwiftUI

@main
struct NIRAPADApp: App {
    var body: some Scene {
        WindowGroup {
            switch AppConfig.appFlavor {
            case "field":
                NativeFieldApp()
            case "citizen":
                NativeCitizenApp()
            default:
                NativeCitizenApp()
            }
        }
    }
}
