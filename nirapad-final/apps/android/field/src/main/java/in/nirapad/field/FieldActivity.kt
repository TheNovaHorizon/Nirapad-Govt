package in.nirapad.field

import android.content.Context
import android.os.Bundle
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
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
import in.nirapad.shared.OfflineDatabase
import in.nirapad.shared.OutboxRow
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
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.GeneralSecurityException
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private data class SyncResult(val synced: Int, val conflicts: Int)

class FieldActivity : ComponentActivity() {
    @Volatile
    private var database: OfflineDatabase? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme {
                FieldScreen(
                    onCapture = ::queueSubmission,
                    onSync = ::syncOutbox,
                    onPendingCount = ::pendingCount,
                    onConflictCount = ::conflictCount,
                )
            }
        }
    }

    private suspend fun offlineDatabase(): OfflineDatabase = withContext(Dispatchers.IO) {
        database ?: synchronized(this@FieldActivity) {
            database ?: run {
                val passphrase = loadOrCreateDatabasePassphrase(applicationContext)
                try {
                    OfflineDatabase.open(applicationContext, passphrase).also { database = it }
                } finally {
                    passphrase.fill(0)
                }
            }
        }
    }

    private suspend fun queueSubmission(clientId: String, requestJson: String) {
        offlineDatabase().outbox().enqueue(
            OutboxRow(
                clientId = clientId,
                payloadJson = requestJson,
                payloadSha256 = sha256Hex(requestJson),
                createdAtEpochMs = System.currentTimeMillis(),
                syncState = "pending",
            ),
        )
    }

    private suspend fun pendingCount(): Int =
        offlineDatabase().outbox().pending().size

    private suspend fun conflictCount(): Int =
        offlineDatabase().outbox().conflicts().size

    private suspend fun syncOutbox(origin: String, token: String): SyncResult =
        withContext(Dispatchers.IO) {
            val dao = offlineDatabase().outbox()
            val pending = dao.pending()
            var synced = 0
            var conflicts = 0
            for (row in pending) {
                val response = sendSubmission(origin, token, row.payloadJson)
                val responseStatus: String
                try {
                    val json = JSONObject(response)
                    UUID.fromString(json.getString("id"))
                    responseStatus = json.getString("status")
                } catch (error: JSONException) {
                    throw IllegalStateException("The API returned an invalid sync response.", error)
                } catch (error: IllegalArgumentException) {
                    throw IllegalStateException("The API returned an invalid sync response.", error)
                }
                when (responseStatus) {
                    "conflict" -> {
                        dao.updateSyncState(row.clientId, "conflict")
                        conflicts += 1
                    }
                    "pending_review", "accepted", "rejected" -> {
                        dao.remove(row.clientId)
                        synced += 1
                    }
                    else -> throw IllegalStateException("The API returned an unknown sync status.")
                }
            }
            SyncResult(synced, conflicts)
        }
}

@Composable
private fun FieldScreen(
    onCapture: suspend (clientId: String, requestJson: String) -> Unit,
    onSync: suspend (origin: String, token: String) -> SyncResult,
    onPendingCount: suspend () -> Int,
    onConflictCount: suspend () -> Int,
) {
    var apiOrigin by remember { mutableStateOf("") }
    var sessionToken by remember { mutableStateOf("") }
    var deviceId by remember { mutableStateOf("") }
    var unitId by remember { mutableStateOf("") }
    var baseVersion by remember { mutableStateOf("") }
    var kind by remember { mutableStateOf("evidence") }
    var payload by remember { mutableStateOf("{\n  \"observation\": \"\"\n}") }
    var kindMenuOpen by remember { mutableStateOf(false) }
    var pendingCount by remember { mutableStateOf<Int?>(null) }
    var conflicts by remember { mutableStateOf<Int?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var message by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    fun launchOperation(action: suspend () -> Unit) {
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
                error = failure.message ?: "The field submission is invalid."
            } catch (failure: IllegalStateException) {
                error = failure.message ?: "The field operation could not be completed."
            } catch (failure: JSONException) {
                error = "Observation payload must be a valid JSON object."
            } catch (failure: GeneralSecurityException) {
                error = "Encrypted local storage could not be unlocked."
            } catch (failure: IOException) {
                error = "Could not reach the NIRAPAD API. The item remains in the encrypted outbox."
            } finally {
                busy = false
            }
        }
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
            Text("NIRAPAD Field", style = MaterialTheme.typography.headlineMedium)
            Text(
                "Capture an observation offline. The outbox is SQLCipher-encrypted; sync requires " +
                    "an active, user-owned field device and a unit in the user's assigned scope.",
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
                value = baseVersion,
                onValueChange = { baseVersion = it },
                label = { Text("Accepted base version UUID (optional)") },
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
                value = deviceId,
                onValueChange = { deviceId = it },
                label = { Text("Registered field device UUID") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value = unitId,
                onValueChange = { unitId = it },
                label = { Text("Assigned geographic unit UUID") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            Box {
                TextButton(onClick = { kindMenuOpen = true }) {
                    Text("Submission type: $kind")
                }
                DropdownMenu(
                    expanded = kindMenuOpen,
                    onDismissRequest = { kindMenuOpen = false },
                ) {
                    listOf("evidence", "correction").forEach { option ->
                        DropdownMenuItem(
                            text = { Text(option.replaceFirstChar(Char::uppercase)) },
                            onClick = {
                                kind = option
                                kindMenuOpen = false
                            },
                        )
                    }
                }
            }
            OutlinedTextField(
                value = payload,
                onValueChange = { payload = it },
                label = { Text("Observation payload (JSON object)") },
                minLines = 5,
                maxLines = 10,
                modifier = Modifier.fillMaxWidth(),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Button(
                    enabled = !busy,
                    onClick = {
                        launchOperation {
                            val clientId = UUID.randomUUID().toString().replace("-", "")
                            val request = createRequestJson(
                                clientId = clientId,
                                deviceId = deviceId,
                                unitId = unitId,
                                baseVersion = baseVersion,
                                kind = kind,
                                payload = payload,
                            )
                            onCapture(clientId, request)
                            pendingCount = onPendingCount()
                            conflicts = onConflictCount()
                            message = "Saved encrypted submission $clientId."
                        }
                    },
                ) {
                    Text("Save offline")
                }
                Button(
                    enabled = !busy && (pendingCount == null || pendingCount!! > 0),
                    onClick = {
                        launchOperation {
                            val sent = onSync(apiOrigin, sessionToken)
                            pendingCount = onPendingCount()
                            conflicts = onConflictCount()
                            message =
                                "${sent.synced} submission(s) synced; ${sent.conflicts} conflict(s) need review."
                        }
                    },
                ) {
                    Text("Sync outbox")
                }
                if (busy) CircularProgressIndicator()
            }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            message?.let { Text(it, color = MaterialTheme.colorScheme.primary) }
            pendingCount?.let { Text("Encrypted outbox: $it pending submission(s).") }
            conflicts?.let { Text("Conflict records retained locally: $it.") }
            Text(
                "Device enrollment, field review decisions, media transfer and maps are not enabled. " +
                    "No alerts are dispatched in Phase 0.",
                style = MaterialTheme.typography.bodySmall,
            )
        }
    }
}

private fun createRequestJson(
    clientId: String,
    deviceId: String,
    unitId: String,
    baseVersion: String,
    kind: String,
    payload: String,
): String {
    val device = UUID.fromString(deviceId.trim())
    val unit = UUID.fromString(unitId.trim())
    val base = baseVersion.trim().takeIf(String::isNotEmpty)?.let(UUID::fromString)
    val jsonPayload = JSONObject(payload)
    val request = JSONObject()
        .put("device_id", device.toString())
        .put("client_id", clientId)
        .put("unit_id", unit.toString())
        .put("kind", kind)
        .put("observed_at", java.time.Instant.now().toString())
        .put("base_version", base?.toString() ?: JSONObject.NULL)
        .put("payload", jsonPayload)
        .put("media_sha256", JSONObject.NULL)
    return request.toString()
}

private fun sendSubmission(origin: String, token: String, requestJson: String): String {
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

    val connection = (URL(uri.toString().trimEnd('/') + "/api/field/submissions")
        .openConnection() as HttpURLConnection)
    try {
        connection.requestMethod = "POST"
        connection.connectTimeout = 10_000
        connection.readTimeout = 15_000
        connection.instanceFollowRedirects = false
        connection.doOutput = true
        connection.setRequestProperty("Accept", "application/json")
        connection.setRequestProperty("Content-Type", "application/json")
        connection.setRequestProperty("Authorization", "Bearer $token")
        connection.outputStream.bufferedWriter(StandardCharsets.UTF_8).use { it.write(requestJson) }

        val status = connection.responseCode
        val responseStream = if (status in 200..299) connection.inputStream else connection.errorStream
        val response = responseStream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
        if (status !in 200..299) {
            val message = try {
                JSONObject(response).optString("message")
            } catch (_: JSONException) {
                null
            }
            throw IllegalStateException(message?.takeIf(String::isNotBlank) ?: "Sync failed ($status).")
        }
        return response
    } finally {
        connection.disconnect()
    }
}

private fun sha256Hex(value: String): String =
    MessageDigest.getInstance("SHA-256")
        .digest(value.toByteArray(StandardCharsets.UTF_8))
        .joinToString("") { byte -> "%02x".format(byte.toInt() and 0xff) }

private fun loadOrCreateDatabasePassphrase(context: Context): ByteArray {
    val alias = "nirapad_field_sqlcipher_wrapper"
    val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    val wrappingKey = (keyStore.getKey(alias, null) as? SecretKey) ?: createWrappingKey(alias)
    val preferences = context.getSharedPreferences("nirapad_field_key", Context.MODE_PRIVATE)
    val stored = preferences.getString("wrapped_passphrase", null)
    if (stored != null) {
        val parts = stored.split(':', limit = 2)
        require(parts.size == 2) { "Encrypted local database key is invalid." }
        val iv = Base64.decode(parts[0], Base64.NO_WRAP)
        val ciphertext = Base64.decode(parts[1], Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, wrappingKey, GCMParameterSpec(128, iv))
        return cipher.doFinal(ciphertext)
    }

    val passphrase = ByteArray(32).also(SecureRandom()::nextBytes)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, wrappingKey)
    val ciphertext = cipher.doFinal(passphrase)
    val encoded = listOf(
        Base64.encodeToString(cipher.iv, Base64.NO_WRAP),
        Base64.encodeToString(ciphertext, Base64.NO_WRAP),
    ).joinToString(":")
    check(preferences.edit().putString("wrapped_passphrase", encoded).commit()) {
        "Encrypted local database key could not be stored."
    }
    return passphrase
}

private fun createWrappingKey(alias: String): SecretKey {
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    generator.init(
        KeyGenParameterSpec.Builder(
            alias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build(),
    )
    return generator.generateKey()
}
