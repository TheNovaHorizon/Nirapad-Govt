package `in`.nirapad.app

import android.net.Uri
import com.google.androidbrowserhelper.trusted.LauncherActivity

/**
 * Opens the NIRAPAD site full screen as a Trusted Web Activity (native/README.md, section 2).
 *
 * The start address is generated at build time from appHost (see app/build.gradle.kts), so the app opens the same
 * host that the Digital Asset Links file (/.well-known/assetlinks.json) names. Chrome verifies that link before it
 * shows the site without an address bar. If verification fails, Chrome opens the site in a normal tab instead.
 */
class NirapadLauncherActivity : LauncherActivity() {

    override fun getLaunchingUrl(): Uri = Uri.parse(BuildConfig.APP_START_URL)
}
