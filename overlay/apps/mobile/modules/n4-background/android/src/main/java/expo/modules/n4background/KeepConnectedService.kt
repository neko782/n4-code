package expo.modules.n4background

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat

/**
 * Keeps the app's network for a few minutes after it leaves the screen. Without a foreground
 * service Android cuts a background app off within seconds and destroys its sockets.
 */
class KeepConnectedService : Service() {
  private val handler = Handler(Looper.getMainLooper())
  private val stop = Runnable { stopSelf() }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val title = intent?.getStringExtra(EXTRA_TITLE).orEmpty()
    val channelName = intent?.getStringExtra(EXTRA_CHANNEL_NAME).orEmpty()
    if (Build.VERSION.SDK_INT >= 26) {
      getSystemService(NotificationManager::class.java).createNotificationChannel(
        NotificationChannel(CHANNEL_ID, channelName, NotificationManager.IMPORTANCE_LOW)
          .apply { setShowBadge(false) }
      )
    }
    val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
    }
    val notification = NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(R.drawable.n4_background_connection)
      .setContentTitle(title)
      .setContentIntent(open)
      .setOngoing(true)
      .setSilent(true)
      // A quick app switch ends before Android shows it.
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_DEFERRED)
      .build()
    try {
      ServiceCompat.startForeground(
        this,
        NOTIFICATION_ID,
        notification,
        if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE else 0,
      )
    } catch (error: IllegalStateException) {
      Log.w("N4Background", "could not keep the connection in the background", error)
      stopSelf()
      return START_NOT_STICKY
    }
    handler.removeCallbacks(stop)
    handler.postDelayed(stop, HOLD_MS)
    return START_NOT_STICKY
  }

  /** Android 14+: its own limit for a short service, about 3 minutes; ignoring it is an ANR. */
  override fun onTimeout(startId: Int) {
    stopSelf()
  }

  override fun onDestroy() {
    handler.removeCallbacks(stop)
    super.onDestroy()
  }

  companion object {
    const val EXTRA_TITLE = "title"
    const val EXTRA_CHANNEL_NAME = "channelName"
    private const val CHANNEL_ID = "n4-background-connection"
    private const val NOTIFICATION_ID = 0x4e34
    private const val HOLD_MS = 170_000L
  }
}
