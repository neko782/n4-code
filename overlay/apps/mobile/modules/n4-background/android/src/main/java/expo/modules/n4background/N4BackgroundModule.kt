package expo.modules.n4background

import android.content.Intent
import android.util.Log
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class N4BackgroundModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("N4Background")

    // Android allows this only for a few seconds after the app leaves the screen.
    Function("hold") { title: String, channelName: String ->
      appContext.reactContext?.let { context ->
        try {
          // Not startForegroundService: that crashes the app if release() wins the race.
          context.startService(
            Intent(context, KeepConnectedService::class.java)
              .putExtra(KeepConnectedService.EXTRA_TITLE, title)
              .putExtra(KeepConnectedService.EXTRA_CHANNEL_NAME, channelName)
          )
        } catch (error: IllegalStateException) {
          Log.w("N4Background", "could not keep the connection in the background", error)
        }
      }
      Unit
    }

    Function("release") {
      appContext.reactContext?.let { context ->
        context.stopService(Intent(context, KeepConnectedService::class.java))
      }
      Unit
    }
  }
}
