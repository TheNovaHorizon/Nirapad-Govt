package in.nirapad.citizen

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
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
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.util.UUID

class CitizenActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme {
                CitizenScreen()
            }
        }
    }
}

@Composable
private fun CitizenScreen() {
    var apiOrigin by remember { mutableStateOf("") }
    var sessionToken by remember { mutableStateOf("") }
    var unitId by remember { mutableStateOf("") }
    var category by remember { mutableStateOf("water") }
    var body by remember { mutableStateOf("") }
    var categoryMenuOpen by remember { mutableStateOf(false) }
    var submitting by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    Scaffold { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("NIRAPAD Citizen", style = MaterialTheme.typography.headlineMedium)
            Text(
                "Send a recommendation to the authorized review team. It will not be published " +
                    "automatically and cannot affect hazard or index calculations.",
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
            OutlinedTextField(
                value = unitId,
                onValueChange = { unitId = it },
                label = { Text("Geographic unit UUID") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            Box {
                TextButton(onClick = { categoryMenuOpen = true }) {
                    Text("Category: $category")
                }
                DropdownMenu(
                    expanded = categoryMenuOpen,
                    onDismissRequest = { categoryMenuOpen = false },
                ) {
                    listOf("water", "shelter", "health", "access", "other").forEach { option ->
                        DropdownMenuItem(
                            text = { Text(option.replaceFirstChar(Char::uppercase)) },
                            onClick = {
                                category = option
                                categoryMenuOpen = false
                            },
                        )
                    }
                }
            }
            OutlinedTextField(
                value = body,
                onValueChange = { body = it },
                label = { Text("Recommendation (10-2,000 characters)") },
                minLines = 4,
                maxLines = 8,
                modifier = Modifier.fillMaxWidth(),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Button(
                    enabled = !submitting,
                    onClick = {
                        submitting = true
                        error = null
                        result = null
                        scope.launch {
                            try {
                                val response = withContext(Dispatchers.IO) {
                                    submitRecommendation(apiOrigin, sessionToken, unitId, category, body)
                                }
                                result = "Received for review. Request ID: $response"
                                body = ""
                            } catch (cancellation: CancellationException) {
                                throw cancellation
                            } catch (failure: IllegalArgumentException) {
                                error = failure.message ?: "Recommendation input is invalid."
                            } catch (failure: IllegalStateException) {
                                error = failure.message ?: "Recommendation could not be submitted."
                            } catch (failure: IOException) {
                                error = "Could not reach the NIRAPAD API. Check the connection and try again."
                            } catch (failure: JSONException) {
                                error = "The API returned an invalid response."
                            } finally {
                                submitting = false
                            }
                        }
                    },
                ) {
                    Text("Submit")
                }
                if (submitting) CircularProgressIndicator()
            }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            result?.let { Text(it, color = MaterialTheme.colorScheme.primary) }
            Text(
                "The session token is kept in memory only. Disconnect by closing this app. " +
                    "Only approved HTTPS origins should be used.",
                style = MaterialTheme.typography.bodySmall,
            )
        }
    }
}

private fun submitRecommendation(
    origin: String,
    token: String,
    unitId: String,
    category: String,
    body: String,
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
    val unitUuid = UUID.fromString(unitId.trim())
    val trimmedBody = body.trim()
    require(trimmedBody.codePointCount(0, trimmedBody.length) in 10..2_000) {
        "Recommendation must be 10-2,000 characters."
    }

    val payload = JSONObject()
        .put("client_id", UUID.randomUUID().toString().replace("-", ""))
        .put("unit_id", unitUuid.toString())
        .put("category", category)
        .put("body", trimmedBody)
        .toString()
    val connection = (URL(uri.toString().trimEnd('/') + "/api/recommendations").openConnection()
        as HttpURLConnection)
    try {
        connection.requestMethod = "POST"
        connection.connectTimeout = 10_000
        connection.readTimeout = 15_000
        connection.instanceFollowRedirects = false
        connection.doOutput = true
        connection.setRequestProperty("Accept", "application/json")
        connection.setRequestProperty("Content-Type", "application/json")
        connection.setRequestProperty("Authorization", "Bearer $token")
        connection.outputStream.bufferedWriter(Charsets.UTF_8).use { it.write(payload) }

        val status = connection.responseCode
        val responseStream = if (status in 200..299) connection.inputStream else connection.errorStream
        val responseText = responseStream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
        if (status !in 200..299) {
            val message = try {
                JSONObject(responseText).optString("message")
            } catch (_: JSONException) {
                null
            }
            throw IllegalStateException(message?.takeIf(String::isNotBlank) ?: "Request failed ($status).")
        }
        return JSONObject(responseText).optString("id").ifBlank {
            throw IllegalStateException("The API returned an invalid recommendation response.")
        }
    } finally {
        connection.disconnect()
    }
}
