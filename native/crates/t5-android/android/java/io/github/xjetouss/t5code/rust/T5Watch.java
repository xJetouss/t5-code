package io.github.xjetouss.t5code.rust;

import android.app.Activity;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.provider.Settings;
import android.service.notification.StatusBarNotification;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.HashSet;
import java.util.Set;

/**
 * Asks the computer every few minutes for agents' questions and shows each as a notification.
 * The computer decides which are due (once nobody used it for three minutes). A service that
 * stays connected would be faster, but Android makes it show a permanent notification.
 */
final class T5Watch {
    private static final String QUESTION_CHANNEL = "questions";
    private static final int QUESTION_ID = 2;
    /** The questions the user was told about or saw in the app. */
    private static final String KNOWN = "known";
    /** Whether {@link #askForNetwork} asked since the notifications were turned on. */
    private static final String ASKED = "asked";
    /** Android stretches this to about ten minutes while the phone sleeps. */
    private static final long CHECK_EVERY_MS = 5 * 60 * 1000;

    static {
        System.loadLibrary("t5_android");
    }

    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    /** The chat on the screen, or an empty string; only used on the main thread. */
    private static String openThread = "";

    /** Whether a check runs; only used on the main thread. */
    private static boolean checking;

    private T5Watch() {}

    /** The texts in the app's language: channel of the questions, question's fallback. */
    private static native String[] nativeLabels(String dataDir);

    /**
     * The questions due now, four strings each: request, thread, chat title, text. Null when the
     * computer can't be reached. Blocks.
     */
    private static native String[] nativeCheck(String dataDir);

    private static boolean wanted(Context context) {
        File dir = context.getFilesDir();
        if (!new File(dir, "session.txt").exists()) return false;
        try {
            byte[] saved = Files.readAllBytes(new File(dir, "notifications.txt").toPath());
            return !new String(saved, StandardCharsets.UTF_8).trim().equals("off");
        } catch (Exception error) {
            return true;
        }
    }

    /** Checks now and every few minutes from now on; runs `done` after this check. */
    static void start(Context caller, Runnable done) {
        Context context = caller.getApplicationContext();
        if (!wanted(context)) {
            done.run();
            return;
        }
        prepareChannels(context);
        alarms(context)
                .setAndAllowWhileIdle(
                        AlarmManager.ELAPSED_REALTIME_WAKEUP,
                        SystemClock.elapsedRealtime() + CHECK_EVERY_MS,
                        alarm(context));
        if (checking) {
            done.run();
            return;
        }
        checking = true;
        String dir = context.getFilesDir().getPath();
        new Thread(
                        () -> {
                            String[] due = nativeCheck(dir);
                            MAIN.post(
                                    () -> {
                                        checking = false;
                                        // It may have been turned off meanwhile.
                                        if (due != null && wanted(context)) show(context, due);
                                        done.run();
                                    });
                        },
                        "t5-check")
                .start();
    }

    /** Asks once to be left out of battery saving: a sleeping phone blocks the network otherwise. */
    static void askForNetwork(Activity activity) {
        PowerManager power = (PowerManager) activity.getSystemService(Context.POWER_SERVICE);
        if (!wanted(activity)
                || power.isIgnoringBatteryOptimizations(activity.getPackageName())
                || store(activity).getBoolean(ASKED, false)) {
            return;
        }
        store(activity).edit().putBoolean(ASKED, true).apply();
        try {
            activity.startActivity(
                    new Intent(
                            Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                            Uri.fromParts("package", activity.getPackageName(), null)));
        } catch (ActivityNotFoundException error) {
            // Then questions wait until the phone wakes up.
        }
    }

    static void stop(Context context) {
        store(context).edit().remove(ASKED).apply();
        alarms(context).cancel(alarm(context));
        show(context, new String[0]);
    }

    /** The app shows this chat now: it needs no notification. */
    static void showing(Context context, String thread) {
        openThread = thread;
        if (!thread.isEmpty()) notifications(context).cancel(thread, QUESTION_ID);
    }

    private static void prepareChannels(Context context) {
        NotificationManager manager = notifications(context);
        // From versions up to 0.1.12: the permanent notification and finished threads.
        manager.deleteNotificationChannel("watch");
        manager.deleteNotificationChannel("finished");
        manager.createNotificationChannel(
                new NotificationChannel(
                        QUESTION_CHANNEL,
                        labels(context)[0],
                        NotificationManager.IMPORTANCE_HIGH));
    }

    private static void show(Context context, String[] due) {
        NotificationManager manager = notifications(context);
        Set<String> known = store(context).getStringSet(KNOWN, new HashSet<>());
        Set<String> requests = new HashSet<>();
        Set<String> threads = new HashSet<>();
        for (int i = 0; i + 3 < due.length; i += 4) {
            String thread = due[i + 1];
            requests.add(due[i]);
            threads.add(thread);
            if (known.contains(due[i]) || thread.equals(openThread)) continue;
            manager.notify(thread, QUESTION_ID, question(context, thread, due[i + 2], due[i + 3]));
        }
        for (StatusBarNotification shown : manager.getActiveNotifications()) {
            if (shown.getId() == QUESTION_ID && !threads.contains(shown.getTag())) {
                manager.cancel(shown.getTag(), QUESTION_ID);
            }
        }
        // "finished" is from versions up to 0.1.12.
        store(context).edit().remove("finished").putStringSet(KNOWN, requests).apply();
    }

    private static Notification question(
            Context context, String thread, String title, String text) {
        String body = text.isEmpty() ? labels(context)[1] : text;
        return new Notification.Builder(context, QUESTION_CHANNEL)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new Notification.BigTextStyle().bigText(body))
                .setCategory(Notification.CATEGORY_MESSAGE)
                .setContentIntent(open(context, thread))
                .setAutoCancel(true)
                .build();
    }

    /** Opens the app at `thread`. */
    private static PendingIntent open(Context context, String thread) {
        Intent intent = new Intent(context, T5Activity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        intent.putExtra(T5Activity.THREAD, thread);
        // Android tells pending intents apart by their address, not by their extras.
        intent.setData(Uri.fromParts("t5thread", thread, null));
        return PendingIntent.getActivity(
                context,
                0,
                intent,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static PendingIntent alarm(Context context) {
        return PendingIntent.getBroadcast(
                context, 0, new Intent(context, T5Receiver.class), PendingIntent.FLAG_IMMUTABLE);
    }

    private static String[] labels(Context context) {
        return nativeLabels(context.getFilesDir().getPath());
    }

    private static SharedPreferences store(Context context) {
        return context.getSharedPreferences("alerts", Context.MODE_PRIVATE);
    }

    private static AlarmManager alarms(Context context) {
        return (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
    }

    private static NotificationManager notifications(Context context) {
        return (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
    }
}
