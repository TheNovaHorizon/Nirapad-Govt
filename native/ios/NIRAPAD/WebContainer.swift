import SwiftUI
import UIKit
import WebKit

/// Shows the NIRAPAD site in a WKWebView. Navigation is limited to HTTPS on the configured host and to the app's own
/// paths. Everything else (other sites, mail, links that ask for a new window outside the app) goes to Safari, so the
/// app cannot be steered to another site.
struct WebContainer: UIViewRepresentable {
    let route: String

    init(route: String = "/citizen/") {
        self.route = route
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()        // the session cookie persists across launches, as in the browser
        config.allowsInlineMediaPlayback = false
        config.preferences.javaScriptEnabled = true
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.mediaTypesRequiringUserActionForPlayback = .all
        config.allowsAirPlayForMediaPlayback = false
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.allowsBackForwardNavigationGestures = true
        view.allowsLinkPreview = false
        if #available(iOS 16.4, *) {
            view.isInspectable = false
        }
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.backgroundColor = .systemBackground
        view.scrollView.backgroundColor = .systemBackground
        view.load(URLRequest(url: AppConfig.startURL(route: route)))
        return view
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let url = action.request.url else {
                decisionHandler(.cancel)
                return
            }
            if AppConfig.isInApp(url) {
                decisionHandler(.allow)
            } else {
                openExternally(url)
                decisionHandler(.cancel)
            }
        }

        /// A link that asks for a new window (target="_blank") stays in the app when it is in the app, else opens in Safari.
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                     for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            guard let url = navigationAction.request.url else { return nil }
            if AppConfig.isInApp(url) {
                webView.load(navigationAction.request)
            } else {
                openExternally(url)
            }
            return nil
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            showUnavailable(webView, error)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            showUnavailable(webView, error)
        }

        private func showUnavailable(_ webView: WKWebView, _ error: Error) {
            // Our own cancelled navigation (an external link handed to Safari) is not a failure to show.
            if (error as NSError).code == NSURLErrorCancelled { return }
            webView.loadHTMLString(AppConfig.unavailablePage, baseURL: AppConfig.startURL)
        }

        private func openExternally(_ url: URL) {
            guard url.scheme == "https" || url.scheme == "mailto" else { return }
            UIApplication.shared.open(url)
        }
    }
}
