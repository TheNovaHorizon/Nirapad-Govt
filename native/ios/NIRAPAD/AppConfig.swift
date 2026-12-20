import Foundation

/// The site the app opens. Read from the NIRAPADHost key in Info.plist (set it before building).
enum AppConfig {
    static let host: String = {
        let value = Bundle.main.object(forInfoDictionaryKey: "NIRAPADHost") as? String ?? ""
        precondition(!value.isEmpty && !value.contains("/") && !value.contains(":") && value.contains("."),
                     "NIRAPADHost must be a bare domain name such as nirapad.example.gov.in")
        return value
    }()

    static var startURL: URL { URL(string: "https://\(host)/citizen/")! }

    /// Only these paths open inside the app. The list must match the Android intent filters (native/android).
    static let inAppPrefixes = ["/citizen", "/field", "/login", "/shared", "/api"]

    /// True only for HTTPS on the NIRAPAD host, on the home page or on one of the in-app paths. A prefix matches
    /// the path itself and anything under it ("/citizen" and "/citizen/x"), never a longer name such as "/citizenship".
    static func isInApp(_ url: URL) -> Bool {
        guard url.scheme == "https", url.host == host else { return false }
        let path = url.path
        if path.isEmpty || path == "/" { return true }
        return inAppPrefixes.contains { path == $0 || path.hasPrefix($0 + "/") }
    }

    /// Shown when the site cannot be reached. Bilingual, like the site, with a link to try again.
    static var unavailablePage: String {
        """
        <!doctype html>
        <html lang="en">
        <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>NIRAPAD</title>
        </head>
        <body style="font-family: -apple-system, system-ui, sans-serif; padding: 24px; color: #0B1220;">
        <h1>NIRAPAD is unavailable</h1>
        <p>The app cannot reach NIRAPAD right now. Check your connection and try again.</p>
        <p>NIRAPAD अभी उपलब्ध नहीं है। अपना कनेक्शन जांचें और फिर से कोशिश करें।</p>
        <p><a href="\(startURL.absoluteString)">Try again · फिर से कोशिश करें</a></p>
        </body>
        </html>
        """
    }
}
