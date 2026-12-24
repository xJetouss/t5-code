package io.github.xjetouss.t5code.rust;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Runs {@link T5Watch}'s check every few minutes, and after a reboot or an update. */
public class T5Receiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        // Android keeps the phone awake and the process alive until this is finished.
        PendingResult result = goAsync();
        T5Watch.start(context, result::finish);
    }
}
