package in.nirapad.operations

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.util.UUID

private data class ChangeRequest(
    val id: String,
    val kind: String,
    val risk: String,
    val status: String,
    val requestedBy: String,
    val reason: String,
    val approverRoles: Set<String>,
    val approvalCount: Int,
    val approvalsRequired: Int,
)

private data class CitizenRecommendation(
    val id: String,
    val unitId: String,
    val category: String,
    val body: String,
)

class OperationsActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme {
                OperationsScreen()
            }
        }
    }
}

@Composable
private fun OperationsScreen() {
    var apiOrigin by remember { mutableStateOf("") }
    var sessionToken by remember { mutableStateOf("") }
    var userId by remember { mutableStateOf<String?>(null) }
    var roles by remember { mutableStateOf(emptySet<String>()) }
    var changes by remember { mutableStateOf(emptyList<ChangeRequest>()) }
    var recommendations by remember { mutableStateOf(emptyList<CitizenRecommendation>()) }
    var rejectionReasons by remember { mutableStateOf(emptyMap<String, String>()) }
    var reviewReasons by remember { mutableStateOf(emptyMap<String, String>()) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var message by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    fun launchRequest(action: suspend () -> Unit) {
        if (busy) return
        busy = true
        error = null
        message = null
        scope.launch {
            try {
                action()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: IllegalArgumentException) {
                error = failure.message ?: "The request is invalid."
            } catch (failure: IllegalStateException) {
                error = failure.message ?: "The request could not be completed."
            } catch (failure: IOException) {
                error = "Could not reach the NIRAPAD API. Check the connection and try again."
            } catch (failure: JSONException) {
                error = "The API returned an invalid response."
            } finally {
                busy = false
            }
        }
    }

    suspend fun loadWorkspace() {
        val me = withContext(Dispatchers.IO) { apiRequest(apiOrigin, sessionToken, "/api/me") }
        val fetchedChanges =
            withContext(Dispatchers.IO) { apiRequest(apiOrigin, sessionToken, "/api/changes") }
        val identity = JSONObject(me)
        userId = identity.getString("id")
        roles = identity.getJSONArray("roles").toStringSet()
        changes = parseChanges(JSONArray(fetchedChanges))
        val canReview = roles.contains("data_steward") || roles.contains("admin")
        val reviewQueue = if (canReview) {
            withContext(Dispatchers.IO) {
                apiRequest(apiOrigin, sessionToken, "/api/recommendations/review")
            }
        } else {
            "[]"
        }
        recommendations = parseRecommendations(JSONArray(reviewQueue))
    }

    Scaffold { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("NIRAPAD Operations", style = MaterialTheme.typography.headlineMedium)
            Text(
                "Review authorized changes. Decisions are audited, self-approval is refused, " +
                    "and scheduled changes are not applied by this client.",
            )
            OutlinedTextField(
                value = apiOrigin,
                onValueChange = { apiOrigin = it },
                label = { Text("API origin (HTTPS)") },
                placeholder = { Text("https://api.example.org") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value = sessionToken,
                onValueChange = { sessionToken = it },
                label = { Text("Bearer session token") },
                visualTransformation = PasswordVisualTransformation(),
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Button(
                    enabled = !busy,
                    onClick = {
                        launchRequest {
                            loadWorkspace()
                            message = "Authenticated workspace connected."
                        }
                    },
                ) {
                    Text(if (userId == null) "Connect" else "Refresh")
                }
                if (userId != null) {
                    TextButton(
                        onClick = {
                            sessionToken = ""
                            userId = null
                            roles = emptySet()
                            changes = emptyList()
                            rejectionReasons = emptyMap()
                            reviewReasons = emptyMap()
                            recommendations = emptyList()
                            message = "Disconnected. Session token discarded."
                        },
                    ) {
                        Text("Disconnect")
                    }
                }
                if (busy) CircularProgressIndicator()
            }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            message?.let { Text(it, color = MaterialTheme.colorScheme.primary) }
            userId?.let {
                Text("User $it · Roles: ${roles.joinToString().ifBlank { "none" }}")
                Text("Phase 0: external alert dispatch is disabled.")
                changes.forEach { change ->
                    Card(modifier = Modifier.fillMaxWidth()) {
                        Column(
                            modifier = Modifier.padding(16.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(change.kind, style = MaterialTheme.typography.titleMedium)
                            Text("${change.risk} risk · ${change.status}")
                            Text(change.reason)
                            Text("${change.approvalCount}/${change.approvalsRequired} approvals")
                            Text("Request ${change.id}", style = MaterialTheme.typography.bodySmall)
                            val eligible =
                                roles.contains("admin") || change.approverRoles.any(roles::contains)
                            if (
                                eligible &&
                                change.requestedBy != userId &&
                                change.status == "submitted"
                            ) {
                                OutlinedTextField(
                                    value = rejectionReasons[change.id].orEmpty(),
                                    onValueChange = { value ->
                                        rejectionReasons = rejectionReasons + (change.id to value)
                                    },
                                    label = { Text("Rejection reason (required to reject)") },
                                    modifier = Modifier.fillMaxWidth(),
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Button(
                                        enabled = !busy,
                                        onClick = {
                                            launchRequest {
                                                withContext(Dispatchers.IO) {
                                                    apiRequest(
                                                        apiOrigin,
                                                        sessionToken,
                                                        "/api/changes/${change.id}/decisions",
                                                        "POST",
                                                        JSONObject().put("decision", "approve"),
                                                    )
                                                }
                                                loadWorkspace()
                                                message = "Approval recorded."
                                            }
                                        },
                                    ) {
                                        Text("Approve")
                                    }
                                    TextButton(
                                        enabled = !busy &&
                                            (rejectionReasons[change.id]?.trim()?.length ?: 0) >= 5,
                                        onClick = {
                                            launchRequest {
                                                withContext(Dispatchers.IO) {
                                                    apiRequest(
                                                        apiOrigin,
                                                        sessionToken,
                                                        "/api/changes/${change.id}/decisions",
                                                        "POST",
                                                        JSONObject()
                                                            .put("decision", "reject")
                                                            .put("reason", rejectionReasons[change.id]?.trim()),
                                                    )
                                                }
                                                loadWorkspace()
                                                rejectionReasons = rejectionReasons - change.id
                                                message = "Rejection recorded."
                                            }
                                        },
                                    ) {
                                        Text("Reject")
                                    }
                                }
                            }
                        }
                    }
                }
                if (changes.isEmpty()) Text("No visible change requests.")
                if (roles.contains("data_steward") || roles.contains("admin")) {
                    Text("Citizen recommendation review", style = MaterialTheme.typography.titleLarge)
                    recommendations.forEach { recommendation ->
                        Card(modifier = Modifier.fillMaxWidth()) {
                            Column(
                                modifier = Modifier.padding(16.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(recommendation.category, style = MaterialTheme.typography.titleMedium)
                                Text(recommendation.body)
                                Text("Unit ${recommendation.unitId}")
                                OutlinedTextField(
                                    value = reviewReasons[recommendation.id].orEmpty(),
                                    onValueChange = { value ->
                                        reviewReasons = reviewReasons + (recommendation.id to value)
                                    },
                                    label = { Text("Review reason (at least 5 characters)") },
                                    modifier = Modifier.fillMaxWidth(),
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Button(
                                        enabled = !busy &&
                                            (reviewReasons[recommendation.id]?.trim()?.length ?: 0) >= 5,
                                        onClick = {
                                            launchRequest {
                                                withContext(Dispatchers.IO) {
                                                    apiRequest(
                                                        apiOrigin,
                                                        sessionToken,
                                                        "/api/recommendations/${recommendation.id}/reviews",
                                                        "POST",
                                                        JSONObject()
                                                            .put("decision", "reviewed")
                                                            .put("reason", reviewReasons[recommendation.id]?.trim()),
                                                    )
                                                }
                                                loadWorkspace()
                                                reviewReasons = reviewReasons - recommendation.id
                                                message = "Recommendation review recorded."
                                            }
                                        },
                                    ) {
                                        Text("Mark reviewed")
                                    }
                                    TextButton(
                                        enabled = !busy &&
                                            (reviewReasons[recommendation.id]?.trim()?.length ?: 0) >= 5,
                                        onClick = {
                                            launchRequest {
                                                withContext(Dispatchers.IO) {
                                                    apiRequest(
                                                        apiOrigin,
                                                        sessionToken,
                                                        "/api/recommendations/${recommendation.id}/reviews",
                                                        "POST",
                                                        JSONObject()
                                                            .put("decision", "dismissed")
                                                            .put("reason", reviewReasons[recommendation.id]?.trim()),
                                                    )
                                                }
                                                loadWorkspace()
                                                reviewReasons = reviewReasons - recommendation.id
                                                message = "Recommendation dismissed with an audit record."
                                            }
                                        },
                                    ) {
                                        Text("Dismiss")
                                    }
                                }
                            }
                        }
                    }
                    if (recommendations.isEmpty()) Text("No scoped recommendations awaiting review.")
                }
            }
            Text(
                "Session tokens remain in memory only. Passkey login, audit-chain browsing, " +
                    "reports and fresh-passkey step-up are not yet available.",
                style = MaterialTheme.typography.bodySmall,
            )
        }
    }
}

private fun JSONArray.toStringSet(): Set<String> =
    buildSet {
        for (index in 0 until length()) add(getString(index))
    }

private fun parseChanges(rows: JSONArray): List<ChangeRequest> =
    buildList {
        for (index in 0 until rows.length()) {
            val row = rows.getJSONObject(index)
            add(
                ChangeRequest(
                    id = UUID.fromString(row.getString("id")).toString(),
                    kind = row.getString("kind"),
                    risk = row.getString("risk"),
                    status = row.getString("status"),
                    requestedBy = row.getString("requested_by"),
                    reason = row.getString("reason"),
                    approverRoles = row.getJSONArray("approver_roles").toStringSet(),
                    approvalCount = row.getInt("approval_count"),
                    approvalsRequired = row.getInt("approvals_required"),
                ),
            )
        }
    }

private fun parseRecommendations(rows: JSONArray): List<CitizenRecommendation> =
    buildList {
        for (index in 0 until rows.length()) {
            val row = rows.getJSONObject(index)
            add(
                CitizenRecommendation(
                    id = UUID.fromString(row.getString("id")).toString(),
                    unitId = UUID.fromString(row.getString("unit_id")).toString(),
                    category = row.getString("category"),
                    body = row.getString("body"),
                ),
            )
        }
    }

private fun apiRequest(
    origin: String,
    token: String,
    path: String,
    method: String = "GET",
    body: JSONObject? = null,
): String {
    val uri = URI.create(origin.trim())
    require(
        uri.scheme == "https" &&
            !uri.host.isNullOrBlank() &&
            uri.userInfo == null &&
            uri.query == null &&
            uri.fragment == null &&
            (uri.path.isNullOrEmpty() || uri.path == "/")
    ) { "Enter an HTTPS API origin without a path, query, or credentials." }
    require(token.isNotBlank()) { "A bearer session token is required." }

    val connection = (URL(uri.toString().trimEnd('/') + path).openConnection() as HttpURLConnection)
    try {
        connection.requestMethod = method
        connection.connectTimeout = 10_000
        connection.readTimeout = 15_000
        connection.instanceFollowRedirects = false
        connection.setRequestProperty("Accept", "application/json")
        connection.setRequestProperty("Authorization", "Bearer $token")
        if (body != null) {
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/json")
            connection.outputStream.bufferedWriter(Charsets.UTF_8).use { it.write(body.toString()) }
        }
        val status = connection.responseCode
        val responseStream = if (status in 200..299) connection.inputStream else connection.errorStream
        val response = responseStream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
        if (status !in 200..299) {
            val message = try {
                JSONObject(response).optString("message")
            } catch (_: JSONException) {
                null
            }
            throw IllegalStateException(message?.takeIf(String::isNotBlank) ?: "Request failed ($status).")
        }
        return response
    } finally {
        connection.disconnect()
    }
}
