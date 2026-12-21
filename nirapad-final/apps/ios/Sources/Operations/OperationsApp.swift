import Foundation
import SwiftUI

@main
struct NirapadOperationsApp: App {
    var body: some Scene {
        WindowGroup {
            OperationsRootView()
        }
    }
}

private struct OperationsUser: Decodable {
    let id: UUID
    let roles: [String]
}

private struct ChangeRequest: Decodable, Identifiable {
    let id: UUID
    let kind: String
    let risk: String
    let status: String
    let requestedBy: UUID
    let reason: String
    let approverRoles: [String]
    let approvalCount: Int
    let approvalsRequired: Int

    enum CodingKeys: String, CodingKey {
        case id
        case kind
        case risk
        case status
        case reason
        case requestedBy = "requested_by"
        case approverRoles = "approver_roles"
        case approvalCount = "approval_count"
        case approvalsRequired = "approvals_required"
    }
}

private struct APIErrorResponse: Decodable {
    let message: String
}

@MainActor
struct OperationsRootView: View {
    @State private var apiOrigin = ""
    @State private var sessionToken = ""
    @State private var user: OperationsUser?
    @State private var changes: [ChangeRequest] = []
    @State private var rejectionReasons: [UUID: String] = [:]
    @State private var isLoading = false
    @State private var errorMessage: String?
    @State private var notice: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("Governed change review") {
                    Text(
                        "Decisions are recorded in the audit chain. Requesters cannot approve " +
                            "their own changes. Scheduled changes are not applied by this client."
                    )
                    .font(.subheadline)

                    TextField("API origin (HTTPS)", text: $apiOrigin)
                        .textInputAutocapitalization(.never)
                        .keyboardType(.URL)
                        .autocorrectionDisabled()

                    SecureField("Bearer session token", text: $sessionToken)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()

                    HStack {
                        Button(user == nil ? "Connect" : "Refresh", action: connect)
                            .disabled(isLoading)
                        if isLoading {
                            ProgressView()
                        }
                        if user != nil {
                            Button("Disconnect", role: .destructive, action: disconnect)
                        }
                    }
                }

                if let user {
                    Section("Session") {
                        Text("User \(user.id.uuidString)")
                        Text("Roles: \(user.roles.joined(separator: ", ").isEmpty ? "none" : user.roles.joined(separator: ", "))")
                        Text("Phase 0: external alert dispatch is disabled.")
                    }
                }

                if let notice {
                    Section("Status") {
                        Text(notice)
                            .foregroundStyle(.green)
                    }
                }

                if let errorMessage {
                    Section("Request failed") {
                        Text(errorMessage)
                            .foregroundStyle(.red)
                    }
                }

                if user != nil {
                    Section("Change requests") {
                        if changes.isEmpty {
                            Text("No visible change requests.")
                                .foregroundStyle(.secondary)
                        }
                        ForEach(changes) { change in
                            VStack(alignment: .leading, spacing: 8) {
                                Text(change.kind)
                                    .font(.headline)
                                Text("\(change.risk.capitalized) risk · \(change.status)")
                                    .font(.subheadline)
                                Text(change.reason)
                                Text("\(change.approvalCount)/\(change.approvalsRequired) approvals")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                                Text("Request \(change.id.uuidString)")
                                    .font(.caption)
                                    .textSelection(.enabled)

                                if canDecide(change) {
                                    TextField(
                                        "Rejection reason (required to reject)",
                                        text: rejectionBinding(for: change.id),
                                        axis: .vertical
                                    )
                                    .lineLimit(2...4)

                                    HStack {
                                        Button("Approve") {
                                            decide(change, decision: "approve")
                                        }
                                        .disabled(isLoading)
                                        Button("Reject", role: .destructive) {
                                            decide(change, decision: "reject")
                                        }
                                        .disabled(
                                            isLoading ||
                                                (rejectionReasons[change.id]?.trimmingCharacters(in: .whitespacesAndNewlines).count ?? 0) < 5
                                        )
                                    }
                                }
                            }
                            .padding(.vertical, 6)
                        }
                    }
                }

                Section {
                    Text(
                        "Session tokens remain in memory only. Passkey login, audit browsing, " +
                            "reports and fresh-passkey step-up are not yet available."
                    )
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                }
            }
            .navigationTitle("NIRAPAD Operations")
        }
    }

    private func rejectionBinding(for id: UUID) -> Binding<String> {
        Binding(
            get: { rejectionReasons[id, default: ""] },
            set: { rejectionReasons[id] = $0 }
        )
    }

    private func canDecide(_ change: ChangeRequest) -> Bool {
        guard let user, change.status == "submitted", change.requestedBy != user.id else {
            return false
        }
        return user.roles.contains("admin") || !Set(change.approverRoles).isDisjoint(with: user.roles)
    }

    private func connect() {
        isLoading = true
        errorMessage = nil
        notice = nil
        Task {
            do {
                try await loadWorkspace()
                notice = "Authenticated workspace connected."
            } catch {
                self.user = nil
                changes = []
                errorMessage = error.localizedDescription
            }
            isLoading = false
        }
    }

    private func loadWorkspace() async throws {
        let identityData = try await request(path: "/api/me")
        let changesData = try await request(path: "/api/changes")
        user = try JSONDecoder().decode(OperationsUser.self, from: identityData)
        changes = try JSONDecoder().decode([ChangeRequest].self, from: changesData)
    }

    private func decide(_ change: ChangeRequest, decision: String) {
        isLoading = true
        errorMessage = nil
        notice = nil
        Task {
            do {
                var payload: [String: String] = ["decision": decision]
                if decision == "reject" {
                    payload["reason"] = rejectionReasons[change.id]?
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                }
                let body = try JSONSerialization.data(withJSONObject: payload)
                _ = try await request(
                    path: "/api/changes/\(change.id.uuidString)/decisions",
                    method: "POST",
                    body: body
                )
                try await loadWorkspace()
                rejectionReasons[change.id] = nil
                notice = decision == "approve" ? "Approval recorded." : "Rejection recorded."
            } catch {
                errorMessage = error.localizedDescription
            }
            isLoading = false
        }
    }

    private func disconnect() {
        sessionToken = ""
        user = nil
        changes = []
        rejectionReasons = [:]
        errorMessage = nil
        notice = "Disconnected. Session token discarded."
    }

    private func request(
        path: String,
        method: String = "GET",
        body: Data? = nil
    ) async throws -> Data {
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
            let origin = components.url
        else {
            throw OperationsError.invalidOrigin
        }
        guard !sessionToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw OperationsError.missingSession
        }

        var urlRequest = URLRequest(url: origin.appending(path: path))
        urlRequest.httpMethod = method
        urlRequest.timeoutInterval = 15
        urlRequest.setValue("application/json", forHTTPHeaderField: "Accept")
        urlRequest.setValue("Bearer \(sessionToken)", forHTTPHeaderField: "Authorization")
        if let body {
            urlRequest.httpBody = body
            urlRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await URLSession.shared.data(for: urlRequest)
        guard let httpResponse = response as? HTTPURLResponse else {
            throw OperationsError.invalidResponse
        }
        guard (200...299).contains(httpResponse.statusCode) else {
            let apiMessage = try? JSONDecoder().decode(APIErrorResponse.self, from: data).message
            throw OperationsError.api(apiMessage ?? "Request failed (\(httpResponse.statusCode)).")
        }
        return data
    }
}

private enum OperationsError: LocalizedError {
    case invalidOrigin
    case missingSession
    case invalidResponse
    case api(String)

    var errorDescription: String? {
        switch self {
        case .invalidOrigin:
            return "Enter an HTTPS API origin without a path, query or credentials."
        case .missingSession:
            return "A bearer session token is required."
        case .invalidResponse:
            return "The API returned an invalid response."
        case .api(let message):
            return message
        }
    }
}
