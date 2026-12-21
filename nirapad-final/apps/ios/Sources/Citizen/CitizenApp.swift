import Foundation
import SwiftUI

@main
struct NirapadCitizenApp: App {
    var body: some Scene {
        WindowGroup {
            CitizenRootView()
        }
    }
}

private struct RecommendationResponse: Decodable {
    let id: UUID
}

private struct APIErrorResponse: Decodable {
    let message: String
}

@MainActor
struct CitizenRootView: View {
    @State private var apiOrigin = ""
    @State private var sessionToken = ""
    @State private var unitID = ""
    @State private var category = "water"
    @State private var recommendation = ""
    @State private var isSubmitting = false
    @State private var errorMessage: String?
    @State private var confirmation: String?

    private let categories = ["water", "shelter", "health", "access", "other"]

    var body: some View {
        NavigationStack {
            Form {
                Section("Submit a recommendation") {
                    Text(
                        "Recommendations go to authorized human review. They are never published " +
                            "automatically and do not affect hazard or index calculations."
                    )
                    .font(.subheadline)

                    TextField("API origin (HTTPS)", text: $apiOrigin)
                        .textInputAutocapitalization(.never)
                        .keyboardType(.URL)
                        .autocorrectionDisabled()

                    SecureField("Bearer session token", text: $sessionToken)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()

                    TextField("Geographic unit UUID", text: $unitID)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()

                    Picker("Category", selection: $category) {
                        ForEach(categories, id: \.self) { value in
                            Text(value.capitalized).tag(value)
                        }
                    }

                    TextField("Recommendation (10-2,000 characters)", text: $recommendation, axis: .vertical)
                        .lineLimit(4...8)

                    Button(action: submit) {
                        if isSubmitting {
                            ProgressView()
                                .frame(maxWidth: .infinity)
                        } else {
                            Text("Submit for review")
                                .frame(maxWidth: .infinity)
                        }
                    }
                    .disabled(isSubmitting)
                }

                if let confirmation {
                    Section("Submitted") {
                        Text(confirmation)
                            .foregroundStyle(.green)
                            .textSelection(.enabled)
                    }
                }

                if let errorMessage {
                    Section("Could not submit") {
                        Text(errorMessage)
                            .foregroundStyle(.red)
                    }
                }

                Section {
                    Text("The session token remains in memory only. Use an approved HTTPS API origin.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .navigationTitle("NIRAPAD Citizen")
        }
    }

    private func submit() {
        isSubmitting = true
        errorMessage = nil
        confirmation = nil
        Task {
            do {
                let result = try await submitRecommendation()
                confirmation = "Received for review. Request ID: \(result.uuidString)"
                recommendation = ""
            } catch {
                errorMessage = error.localizedDescription
            }
            isSubmitting = false
        }
    }

    private func submitRecommendation() async throws -> UUID {
        guard
            let components = URLComponents(string: apiOrigin.trimmingCharacters(in: .whitespacesAndNewlines)),
            components.scheme == "https",
            let host = components.host,
            !host.isEmpty,
            components.user == nil,
            components.password == nil,
            components.query == nil,
            components.fragment == nil,
            components.path.isEmpty || components.path == "/",
            let origin = components.url,
            let unit = UUID(uuidString: unitID.trimmingCharacters(in: .whitespacesAndNewlines))
        else {
            throw RecommendationError.invalidOriginOrUnit
        }
        guard !sessionToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw RecommendationError.missingSession
        }
        let trimmedBody = recommendation.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (10...2_000).contains(trimmedBody.unicodeScalars.count) else {
            throw RecommendationError.invalidBody
        }

        var request = URLRequest(url: origin.appending(path: "/api/recommendations"))
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(sessionToken)", forHTTPHeaderField: "Authorization")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "client_id": UUID().uuidString.replacingOccurrences(of: "-", with: ""),
            "unit_id": unit.uuidString,
            "category": category,
            "body": trimmedBody,
        ])

        let (data, response) = try await URLSession.shared.data(for: request)
        guard let httpResponse = response as? HTTPURLResponse else {
            throw RecommendationError.invalidResponse
        }
        guard (200...299).contains(httpResponse.statusCode) else {
            let apiMessage = try? JSONDecoder().decode(APIErrorResponse.self, from: data).message
            throw RecommendationError.api(apiMessage ?? "Request failed (\(httpResponse.statusCode)).")
        }
        return try JSONDecoder().decode(RecommendationResponse.self, from: data).id
    }
}

private enum RecommendationError: LocalizedError {
    case invalidOriginOrUnit
    case missingSession
    case invalidBody
    case invalidResponse
    case api(String)

    var errorDescription: String? {
        switch self {
        case .invalidOriginOrUnit:
            return "Enter an HTTPS API origin without a path, query or credentials, and a valid unit UUID."
        case .missingSession:
            return "A bearer session token is required."
        case .invalidBody:
            return "Recommendation must be 10-2,000 characters."
        case .invalidResponse:
            return "The API returned an invalid response."
        case .api(let message):
            return message
        }
    }
}
