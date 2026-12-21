package io.github.xjetouss.t5code.rust;

import android.app.NativeActivity;
import android.content.Context;
import android.os.Build;
import android.os.Bundle;
import android.text.Editable;
import android.text.InputType;
import android.text.TextWatcher;
import android.view.View;
import android.view.WindowInsetsController;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.FrameLayout;

/**
 * NativeActivity plus one hidden text field. Android hands the on-screen keyboard's text
 * (umlauts, autocorrect, voice typing) only to a real text view, so the Rust UI shows a
 * keyboard through this field and gets its whole text back after every change. Everything
 * else is Rust (libt5_android.so).
 */
public class T5Activity extends NativeActivity {
    private EditText field;
    /** True while Rust sets the text, so the change is not sent back. */
    private boolean syncing;

    static {
        // NativeActivity opens the library itself; loading it here too binds the two native
        // methods below to it (the same library, opened once).
        System.loadLibrary("t5_android");
    }

    private static native void nativeText(String text);

    private static native void nativeAction();

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        field = new EditText(this);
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
                        if (!syncing) nativeText(text.toString());
                    }
                });
        field.setOnEditorActionListener(
                (view, action, event) -> {
                    nativeAction();
                    return true;
                });
        addContentView(field, new FrameLayout.LayoutParams(1, 1));
    }

    /** Called from the Rust thread: shows the keyboard for a field holding `text`. */
    public void showInput(final String text) {
        runOnUiThread(
                () -> {
                    setText(text);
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

    /** Called from the Rust thread when the text changed there (sent, pasted, hardware keys). */
    public void setInputText(final String text) {
        runOnUiThread(() -> setText(text));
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

    private void setText(String text) {
        if (text.contentEquals(field.getText())) return;
        syncing = true;
        field.setText(text);
        field.setSelection(field.length());
        syncing = false;
    }

    private InputMethodManager keyboard() {
        return (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
    }
}
