import Foundation

/// The site the app opens. Read from the NIRAPADHost key in Info.plist (set it before building).
enum AppConfig {
    static let appFlavor: String = {
        let value = Bundle.main.object(forInfoDictionaryKey: "NIRAPADAppFlavor") as? String ?? "citizen"
        return value == "field" ? "field" : "citizen"
    }()
    static let host: String = {
        let value = Bundle.main.object(forInfoDictionaryKey: "NIRAPADHost") as? String ?? ""
        precondition(!value.isEmpty && !value.contains("/") && !value.contains(":") && value.contains("."),
                     "NIRAPADHost must be a bare domain name such as nirapad.example.gov.in")
        return value
    }()

    static var startURL: URL { URL(string: "https://\(host)/citizen/")! }
    static func startURL(route: String) -> URL {
        guard route.hasPrefix("/"), !route.contains("://") else { return startURL }
        return URL(string: "https://\(host)\(route)") ?? startURL
    }

    /// Only these paths open inside the app. The list must match the Android intent filters (native/android).
    static let inAppPrefixes = ["/citizen", "/field", "/control-room", "/login", "/shared", "/api"]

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
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'">
        <title>NIRAPAD</title>
        <style>
          :root { color-scheme: light dark; }
          body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; box-sizing: border-box; font-family: -apple-system, system-ui, sans-serif; background: #0B1220; color: #F8FAFC; }
          main { max-width: 480px; text-align: center; }
          h1 { margin: 0 0 12px; font-size: 28px; }
          p { line-height: 1.6; }
          a { display: inline-block; min-height: 44px; padding: 11px 18px; margin-top: 8px; border-radius: 8px; background: #2563EB; color: #FFFFFF; font-weight: 700; text-decoration: none; }
        </style>
        </head>
        <body>
        <main role="alert" aria-live="assertive">
          <h1>NIRAPAD is unavailable</h1>
          <p>The app cannot reach NIRAPAD right now. Check your connection and try again.</p>
          <p lang="hi">NIRAPAD अभी उपलब्ध नहीं है। अपना कनेक्शन जांचें और फिर से कोशिश करें।</p>
          <p><a href="\(startURL.absoluteString)">Try again · फिर से कोशिश करें</a></p>
        </main>
        </body>
        </html>
        """
    }
}
