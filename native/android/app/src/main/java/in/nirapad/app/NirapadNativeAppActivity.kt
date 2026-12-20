package `in`.nirapad.app

import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.res.stringResource

class NirapadNativeAppActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme {
                Surface(modifier = Modifier.fillMaxSize()) {
                    AppPortfolio(
                        onOpen = { path -> openHttpsPath(path) },
                    )
                }
            }
        }
    }

    private fun openHttpsPath(path: String) {
        val host = BuildConfig.APP_START_URL
            .removePrefix("https://")
            .substringBefore('/')
        val intent = CustomTabsIntent.Builder()
            .setShowTitle(true)
            .setUrlBarHidingEnabled(false)
            .build()
        intent.launchUrl(this, Uri.parse("https://$host$path"))
    }
}

@Composable
private fun AppPortfolio(onOpen: (String) -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Text(
            text = "NIRAPAD",
            style = MaterialTheme.typography.headlineMedium,
            fontWeight = FontWeight.Bold,
        )
        Text(
            text = stringResource(R.string.portfolio_intro),
            style = MaterialTheme.typography.bodyMedium,
        )
        Button(
            onClick = { onOpen("/field/") },
            modifier = Modifier.fillMaxWidth(),
        ) { Text(stringResource(R.string.field_app)) }
        Button(
            onClick = { onOpen("/citizen/") },
            modifier = Modifier.fillMaxWidth(),
        ) { Text(stringResource(R.string.citizen_app)) }
        Button(
            onClick = { onOpen("/control-room/") },
            modifier = Modifier.fillMaxWidth(),
        ) { Text(stringResource(R.string.operations_app)) }
    }
}
