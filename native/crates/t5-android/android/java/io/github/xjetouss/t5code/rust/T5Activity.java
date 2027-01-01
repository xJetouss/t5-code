package io.github.xjetouss.t5code.rust;

import android.Manifest;
import android.app.NativeActivity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.text.Editable;
import android.text.InputType;
import android.text.TextWatcher;
import android.view.View;
import android.view.WindowInsetsController;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.FrameLayout;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;

/**
 * NativeActivity plus one hidden text field. Android hands the on-screen keyboard's text
 * (umlauts, autocorrect, voice typing) only to a real text view, so the Rust UI shows a
 * keyboard through this field and gets its whole text and caret back after every change. It
 * also opens Android's file picker, whose answer only an activity gets. Everything else is Rust (libt5_android.so).
 */
public class T5Activity extends NativeActivity {
    private static final int PICK_FILES = 21;
    private static final int ALLOW_NOTIFICATIONS = 22;

    /** The chat a tapped notification opens. */
    static final String THREAD = "thread";

    /** One byte more than the app takes, so a file that is too big still shows as such. */
    private static final long MAX_BYTES = 50L * 1024 * 1024 + 1;

    private EditText field;
    /** True while Rust sets the text, so the change is not sent back. */
    private boolean syncing;

    static {
        // NativeActivity opens the library itself; loading it here too binds the native
        // methods below to it (the same library, opened once).
        System.loadLibrary("t5_android");
    }

    /** The field's text and its caret, in UTF-16 units. */
    private static native void nativeText(String text, int caret);

    private static native void nativeSelection(int caret);

    /** A picked file, copied to `path`; a null path when it can't be read. */
    private static native void nativeFile(String path, String name, String mime);

    private static native void nativeAction();

    /** A notification for this chat was tapped. */
    private static native void nativeOpenThread(String thread);

    private static native void nativeNotificationsDenied();

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (state == null) {
            openTapped(getIntent());
            File[] old = pickedDir().listFiles();
            if (old != null) for (File file : old) file.delete();
        }
        // Sliding on the keyboard's space bar moves this field's caret.
        field =
                new EditText(this) {
                    @Override
                    protected void onSelectionChanged(int start, int end) {
                        super.onSelectionChanged(start, end);
                        if (!syncing) nativeSelection(end);
                    }
                };
        field.setAlpha(0f);
        field.setInputType(
                InputType.TYPE_CLASS_TEXT
                        | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
                        | InputType.TYPE_TEXT_FLAG_AUTO_CORRECT);
        field.setImeOptions(EditorInfo.IME_ACTION_SEND | EditorInfo.IME_FLAG_NO_FULLSCREEN);
        field.addTextChangedListener(
                new TextWatcher() {
                    public void beforeTextChanged(CharSequence s, int a, int b, int c) {}

                    public void onTextChanged(CharSequence s, int a, int b, int c) {}

                    public void afterTextChanged(Editable text) {
                        if (!syncing) nativeText(text.toString(), field.getSelectionEnd());
                    }
                });
        field.setOnEditorActionListener(
                (view, action, event) -> {
                    nativeAction();
                    return true;
                });
        addContentView(field, new FrameLayout.LayoutParams(400, 100));
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        openTapped(intent);
    }

    private static void openTapped(Intent intent) {
        // The list of recent apps starts the app with the old intent again.
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return;
        String thread = intent.getStringExtra(THREAD);
        if (thread != null) nativeOpenThread(thread);
    }

    /** Called from the Rust thread: notify about questions from now on. */
    public void startWatch() {
        runOnUiThread(
                () -> {
                    if (Build.VERSION.SDK_INT >= 33
                            && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                                    != PackageManager.PERMISSION_GRANTED) {
                        requestPermissions(
                                new String[] {Manifest.permission.POST_NOTIFICATIONS},
                                ALLOW_NOTIFICATIONS);
                    } else {
                        watch();
                    }
                });
    }

    private void watch() {
        T5Watch.start(this, () -> {});
        T5Watch.askForNetwork(this);
    }

    /** Called from the Rust thread. */
    public void stopWatch() {
        runOnUiThread(() -> T5Watch.stop(this));
    }

    /** Called from the Rust thread: the chat on the screen, empty for none. */
    public void setOpenThread(final String thread) {
        runOnUiThread(() -> T5Watch.showing(this, thread));
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] names, int[] results) {
        super.onRequestPermissionsResult(request, names, results);
        // No results: the question was interrupted, not answered.
        if (request != ALLOW_NOTIFICATIONS || results.length == 0) return;
        if (results[0] == PackageManager.PERMISSION_GRANTED) watch();
        else nativeNotificationsDenied();
    }

    @Override
    protected void onDestroy() {
        T5Watch.showing(this, "");
        super.onDestroy();
    }

    /** Called from the Rust thread: shows the keyboard for a field holding `text`. */
    public void showInput(final String text, final int caret) {
        runOnUiThread(
                () -> {
                    setText(text, caret);
                    field.requestFocus();
                    keyboard().showSoftInput(field, InputMethodManager.SHOW_IMPLICIT);
                });
    }

    /** Called from the Rust thread. */
    public void hideInput() {
        runOnUiThread(
                () -> {
                    keyboard().hideSoftInputFromWindow(field.getWindowToken(), 0);
                    field.clearFocus();
                });
    }

    /** Called from the Rust thread when the text or caret changed there (sent, pasted, tapped). */
    public void setInputText(final String text, final int caret) {
        runOnUiThread(() -> setText(text, caret));
    }

    /** Called from the Rust thread: a code block's copy button. */
    public void copyText(final String text) {
        runOnUiThread(
                () -> {
                    ClipboardManager clipboard =
                            (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                    clipboard.setPrimaryClip(ClipData.newPlainText("T5 Code", text));
                });
    }

    /** Called from the Rust thread: a web address or mail link tapped in a chat. */
    public void openLink(final String url) {
        runOnUiThread(
                () -> {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                    } catch (RuntimeException error) {
                        // No app opens it.
                    }
                });
    }

    /** Called from the Rust thread: Android's file picker, for any number of files. */
    public void pickFiles() {
        runOnUiThread(
                () -> {
                    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType("*/*");
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    try {
                        startActivityForResult(intent, PICK_FILES);
                    } catch (RuntimeException error) {
                        nativeFile(null, null, null);
                    }
                });
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != PICK_FILES || result != RESULT_OK || data == null) return;
        final List<Uri> files = new ArrayList<>();
        ClipData clip = data.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) files.add(clip.getItemAt(i).getUri());
        } else if (data.getData() != null) {
            files.add(data.getData());
        }
        new Thread(
                        () -> {
                            for (Uri uri : files) copyPicked(uri);
                        })
                .start();
    }

    private File pickedDir() {
        return new File(getCacheDir(), "picked");
    }

    /** Copies a picked file to the cache: only this activity may read the original. */
    private void copyPicked(Uri uri) {
        File copy = null;
        try {
            File dir = pickedDir();
            dir.mkdirs();
            copy = File.createTempFile("file", null, dir);
            try (InputStream in = getContentResolver().openInputStream(uri);
                    OutputStream out = new FileOutputStream(copy)) {
                byte[] buffer = new byte[65536];
                long total = 0;
                int count;
                while (total < MAX_BYTES && (count = in.read(buffer)) > 0) {
                    out.write(buffer, 0, count);
                    total += count;
                }
            }
            String mime = getContentResolver().getType(uri);
            nativeFile(copy.getPath(), displayName(uri), mime == null ? "" : mime);
        } catch (Exception error) {
            if (copy != null) copy.delete();
            nativeFile(null, null, null);
        }
    }

    private String displayName(Uri uri) {
        String[] columns = {OpenableColumns.DISPLAY_NAME};
        try (Cursor cursor = getContentResolver().query(uri, columns, null, null, null)) {
            if (cursor != null && cursor.moveToFirst() && !cursor.isNull(0)) {
                return cursor.getString(0);
            }
        } catch (RuntimeException error) {
            // The address's last part has to do.
        }
        String last = uri.getLastPathSegment();
        return last == null ? "file" : last;
    }

    /** Called from the Rust thread: "dark" for light icons on a dark app, else dark icons. */
    public void setSystemBars(final String mode) {
        final boolean dark = "dark".equals(mode);
        runOnUiThread(
                () -> {
                    if (Build.VERSION.SDK_INT >= 30) {
                        WindowInsetsController controller = getWindow().getInsetsController();
                        if (controller == null) return;
                        int light =
                                WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                        controller.setSystemBarsAppearance(dark ? 0 : light, light);
                    } else {
                        View decor = getWindow().getDecorView();
                        int flags = decor.getSystemUiVisibility();
                        int light = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                        decor.setSystemUiVisibility(dark ? flags & ~light : flags | light);
                    }
                });
    }

    private void setText(String text, int caret) {
        syncing = true;
        if (!text.contentEquals(field.getText())) field.setText(text);
        field.setSelection(Math.max(0, Math.min(caret, field.length())));
        syncing = false;
    }

    private InputMethodManager keyboard() {
        return (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
    }
}
