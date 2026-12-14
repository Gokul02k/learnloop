package com.learnloop.app

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

/**
 * The daily study reminder: one alarm a day at the chosen time, which shows a notification
 * unless the learner has already studied that day. The page supplies the wording and the
 * "studied today" flag each time it loads its state.
 */
object Reminder {
    private const val PREFS = "reminder"
    private const val CHANNEL = "study"
    private const val NOTIFICATION_ID = 1

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun today(): String = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())

    private fun notifications(ctx: Context) = ctx.getSystemService(NotificationManager::class.java)

    fun enabled(ctx: Context) = prefs(ctx).getBoolean("enabled", false)

    fun get(ctx: Context): JSONObject {
        val p = prefs(ctx)
        return JSONObject()
            .put("enabled", p.getBoolean("enabled", false))
            .put("hour", p.getInt("hour", 19))
            .put("minute", p.getInt("minute", 0))
            .put("allowed", notifications(ctx).areNotificationsEnabled())
    }

    fun set(ctx: Context, enabled: Boolean, hour: Int, minute: Int) {
        prefs(ctx).edit()
            .putBoolean("enabled", enabled)
            .putInt("hour", hour.coerceIn(0, 23))
            .putInt("minute", minute.coerceIn(0, 59))
            .apply()
        schedule(ctx)
    }

    /** Remembers what the next reminder should say and whether today's study is done. */
    fun sync(ctx: Context, text: String, studiedToday: Boolean) {
        val edit = prefs(ctx).edit().putString("text", text)
        if (studiedToday) edit.putString("studiedDay", today())
        edit.apply()
    }

    private fun alarmIntent(ctx: Context) = PendingIntent.getBroadcast(
        ctx, 0, Intent(ctx, ReminderReceiver::class.java),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    /** Sets (or clears) the alarm for the next reminder time. Safe to call at any time. */
    fun schedule(ctx: Context) {
        val alarms = ctx.getSystemService(AlarmManager::class.java)
        val intent = alarmIntent(ctx)
        alarms.cancel(intent)
        if (!enabled(ctx)) return
        val p = prefs(ctx)
        val next = Calendar.getInstance().apply {
            set(Calendar.HOUR_OF_DAY, p.getInt("hour", 19))
            set(Calendar.MINUTE, p.getInt("minute", 0))
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
            if (timeInMillis <= System.currentTimeMillis() + 5_000) add(Calendar.DAY_OF_YEAR, 1)
        }
        // Inexact on purpose: Android may deliver it a few minutes late while the phone
        // sleeps, and in return no "exact alarm" permission is needed.
        alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next.timeInMillis, intent)
    }

    /** Shows the reminder, unless the learner already studied today. */
    fun show(ctx: Context) {
        val p = prefs(ctx)
        if (p.getString("studiedDay", "") == today()) return
        val manager = notifications(ctx)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, "Study reminder", NotificationManager.IMPORTANCE_DEFAULT)
        )
        val text = p.getString("text", null)?.takeIf { it.isNotBlank() } ?: "A few minutes today keeps your learning going."
        val open = PendingIntent.getActivity(
            ctx, 0, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = Notification.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_learnloop)
            .setColor(ctx.getColor(R.color.ll_accent))
            .setContentTitle("Time to study")
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setContentIntent(open)
            .setAutoCancel(true)
            .build()
        manager.notify(NOTIFICATION_ID, notification) // dropped by Android if notifications are not allowed
    }
}

/** Fires at the reminder time: show today's reminder and set the alarm for tomorrow. */
class ReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (!Reminder.enabled(context)) return
        Reminder.show(context)
        Reminder.schedule(context)
    }
}

/** Alarms are lost when the phone restarts or the app is updated; set the reminder again. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            Reminder.schedule(context)
        }
    }
}
