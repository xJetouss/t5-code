//! The NativeActivity glue: Android calls `ANativeActivity_onCreate`, the app runs on its own
//! thread with a looper, takes touches and keys from the input queue and draws each frame into
//! the window's buffer. Clipboard and key characters come through JNI; the soft keyboard through
//! the activity.

use std::ffi::{CStr, c_void};
use std::path::PathBuf;
use std::ptr::{NonNull, null_mut};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use jni::objects::{JObject, JString, JValue};
use jni::{JNIEnv, JavaVM};
use ndk::looper::ThreadLooper;
use ndk::native_window::NativeWindow;
use ndk_sys as ffi;
use tiny_skia::Pixmap;

use crate::ui::{App, Insets, Request};

/// What the main thread's callbacks hand to the app thread.
#[derive(Default)]
struct Shared {
    window: Option<NativeWindow>,
    queue: usize,
    /// Visible part of the window (left, top, right, bottom): smaller while the keyboard shows.
    content: Option<(i32, i32, i32, i32)>,
    configuration_changed: bool,
    redraw: bool,
    destroyed: bool,
}

struct Glue {
    shared: Mutex<Shared>,
    /// The app thread's looper, set once it runs.
    looper: Mutex<usize>,
    ready: Condvar,
    thread: Mutex<Option<std::thread::JoinHandle<()>>>,
    activity: usize,
}

const INPUT_IDENT: i32 = 1;

fn glue<'a>(activity: *mut ffi::ANativeActivity) -> &'a Arc<Glue> {
    unsafe { &*((*activity).instance as *const Arc<Glue>) }
}

fn wake(glue: &Glue) {
    let looper = *glue.looper.lock().unwrap();
    if looper != 0 {
        unsafe { ffi::ALooper_wake(looper as *mut ffi::ALooper) };
    }
}

/// # Safety
/// Called by Android's NativeActivity with a valid activity.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ANativeActivity_onCreate(
    activity: *mut ffi::ANativeActivity,
    _saved_state: *mut c_void,
    _saved_state_size: usize,
) {
    let glue = Arc::new(Glue {
        shared: Mutex::new(Shared::default()),
        looper: Mutex::new(0),
        ready: Condvar::new(),
        thread: Mutex::new(None),
        activity: activity as usize,
    });
    unsafe {
        let callbacks = &mut *(*activity).callbacks;
        callbacks.onDestroy = Some(on_destroy);
        callbacks.onNativeWindowCreated = Some(on_window_created);
        callbacks.onNativeWindowDestroyed = Some(on_window_destroyed);
        callbacks.onNativeWindowResized = Some(on_window_changed);
        callbacks.onNativeWindowRedrawNeeded = Some(on_window_changed);
        callbacks.onInputQueueCreated = Some(on_input_queue_created);
        callbacks.onInputQueueDestroyed = Some(on_input_queue_destroyed);
        callbacks.onContentRectChanged = Some(on_content_rect_changed);
        callbacks.onConfigurationChanged = Some(on_configuration_changed);
        callbacks.onWindowFocusChanged = Some(on_focus_changed);
        callbacks.onSaveInstanceState = Some(on_save_instance_state);
        (*activity).instance = Box::into_raw(Box::new(glue.clone())) as *mut c_void;
    }
    let thread_glue = glue.clone();
    let handle = std::thread::Builder::new()
        .name("t5-app".into())
        .spawn(move || run(thread_glue))
        .expect("start the app thread");
    *glue.thread.lock().unwrap() = Some(handle);
    // Callbacks need the app's looper (to attach the input queue), so wait until it exists.
    let mut looper = glue.looper.lock().unwrap();
    while *looper == 0 {
        looper = glue.ready.wait(looper).unwrap();
    }
}

unsafe extern "C" fn on_destroy(activity: *mut ffi::ANativeActivity) {
    let glue = glue(activity).clone();
    glue.shared.lock().unwrap().destroyed = true;
    wake(&glue);
    if let Some(handle) = glue.thread.lock().unwrap().take() {
        let _ = handle.join();
    }
    unsafe {
        drop(Box::from_raw((*activity).instance as *mut Arc<Glue>));
        (*activity).instance = null_mut();
    }
}

unsafe extern "C" fn on_window_created(
    activity: *mut ffi::ANativeActivity,
    window: *mut ffi::ANativeWindow,
) {
    let glue = glue(activity);
    if let Some(pointer) = NonNull::new(window) {
        let window = unsafe { NativeWindow::clone_from_ptr(pointer) };
        // RGBA, 8 bits each, as tiny-skia draws.
        unsafe { ffi::ANativeWindow_setBuffersGeometry(window.ptr().as_ptr(), 0, 0, 1) };
        let mut shared = glue.shared.lock().unwrap();
        shared.window = Some(window);
        shared.redraw = true;
    }
    wake(glue);
}

unsafe extern "C" fn on_window_destroyed(
    activity: *mut ffi::ANativeActivity,
    _: *mut ffi::ANativeWindow,
) {
    // Takes the lock the app thread holds while drawing, so no frame outlives the window.
    glue(activity).shared.lock().unwrap().window = None;
}

unsafe extern "C" fn on_window_changed(
    activity: *mut ffi::ANativeActivity,
    _: *mut ffi::ANativeWindow,
) {
    let glue = glue(activity);
    glue.shared.lock().unwrap().redraw = true;
    wake(glue);
}

unsafe extern "C" fn on_focus_changed(activity: *mut ffi::ANativeActivity, _: i32) {
    let glue = glue(activity);
    glue.shared.lock().unwrap().redraw = true;
    wake(glue);
}

unsafe extern "C" fn on_input_queue_created(
    activity: *mut ffi::ANativeActivity,
    queue: *mut ffi::AInputQueue,
) {
    let glue = glue(activity);
    let looper = *glue.looper.lock().unwrap();
    let mut shared = glue.shared.lock().unwrap();
    unsafe {
        ffi::AInputQueue_attachLooper(
            queue,
            looper as *mut ffi::ALooper,
            INPUT_IDENT,
            None,
            null_mut(),
        );
    }
    shared.queue = queue as usize;
}

unsafe extern "C" fn on_input_queue_destroyed(
    activity: *mut ffi::ANativeActivity,
    queue: *mut ffi::AInputQueue,
) {
    let mut shared = glue(activity).shared.lock().unwrap();
    unsafe { ffi::AInputQueue_detachLooper(queue) };
    shared.queue = 0;
}

unsafe extern "C" fn on_content_rect_changed(
    activity: *mut ffi::ANativeActivity,
    rect: *const ffi::ARect,
) {
    let glue = glue(activity);
    let rect = unsafe { &*rect };
    let mut shared = glue.shared.lock().unwrap();
    shared.content = Some((rect.left, rect.top, rect.right, rect.bottom));
    shared.redraw = true;
    drop(shared);
    wake(glue);
}

unsafe extern "C" fn on_configuration_changed(activity: *mut ffi::ANativeActivity) {
    let glue = glue(activity);
    glue.shared.lock().unwrap().configuration_changed = true;
    wake(glue);
}

unsafe extern "C" fn on_save_instance_state(
    _: *mut ffi::ANativeActivity,
    size: *mut usize,
) -> *mut c_void {
    unsafe { *size = 0 };
    null_mut()
}

/// Screen density (px per dp) and whether the system uses dark mode.
fn configuration(activity: *mut ffi::ANativeActivity) -> (f32, bool) {
    unsafe {
        let configuration = ffi::AConfiguration_new();
        ffi::AConfiguration_fromAssetManager(configuration, (*activity).assetManager);
        let density = ffi::AConfiguration_getDensity(configuration);
        let night = ffi::AConfiguration_getUiModeNight(configuration);
        ffi::AConfiguration_delete(configuration);
        let dp = if density > 0 && density < 0xfffe {
            density as f32 / 160.0
        } else {
            2.0
        };
        (dp, night == ffi::ACONFIGURATION_UI_MODE_NIGHT_YES as i32)
    }
}

/// What the activity sent: the text field's whole text and caret, its caret alone, the action
/// key, or a picked file (path, name, type; None when it can't be read).
enum Keyboard {
    Text(String, i32),
    Selection(i32),
    File(Option<(String, String, String)>),
    Action,
    /// A tapped notification's chat.
    OpenThread(String),
    NotificationsDenied,
}

static KEYBOARD: Mutex<Vec<Keyboard>> = Mutex::new(Vec::new());
/// The app thread's looper, to wake it when the keyboard sends something.
static LOOPER: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn keyboard_event(event: Keyboard) {
    KEYBOARD.lock().unwrap().push(event);
    let looper = LOOPER.load(std::sync::atomic::Ordering::Acquire);
    if looper != 0 {
        unsafe { ndk_sys::ALooper_wake(looper as *mut ndk_sys::ALooper) };
    }
}

/// `T5Activity.nativeText`: the keyboard's field changed.
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_xjetouss_t5code_rust_T5Activity_nativeText(
    mut env: JNIEnv,
    _class: jni::objects::JClass,
    text: jni::objects::JString,
    caret: jni::sys::jint,
) {
    if let Ok(text) = env.get_string(&text) {
        keyboard_event(Keyboard::Text(text.into(), caret));
    }
}

/// `T5Activity.nativeSelection`: the caret moved, as by sliding on the space bar.
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_xjetouss_t5code_rust_T5Activity_nativeSelection(
    _env: JNIEnv,
    _class: jni::objects::JClass,
    caret: jni::sys::jint,
) {
    keyboard_event(Keyboard::Selection(caret));
}

/// `T5Activity.nativeFile`: a file from the picker.
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_xjetouss_t5code_rust_T5Activity_nativeFile(
    mut env: JNIEnv,
    _class: jni::objects::JClass,
    path: jni::objects::JString,
    name: jni::objects::JString,
    mime: jni::objects::JString,
) {
    let mut text = |value: &JString| -> Option<String> {
        if value.is_null() {
            return None;
        }
        env.get_string(value).ok().map(Into::into)
    };
    let file = (|| Some((text(&path)?, text(&name)?, text(&mime)?)))();
    keyboard_event(Keyboard::File(file));
}

/// `T5Activity.nativeAction`: the keyboard's send key.
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_xjetouss_t5code_rust_T5Activity_nativeAction(
    _env: JNIEnv,
    _class: jni::objects::JClass,
) {
    keyboard_event(Keyboard::Action);
}

/// `T5Activity.nativeOpenThread`: a notification was tapped.
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_xjetouss_t5code_rust_T5Activity_nativeOpenThread(
    mut env: JNIEnv,
    _class: jni::objects::JClass,
    thread: JString,
) {
    if let Ok(thread) = env.get_string(&thread) {
        keyboard_event(Keyboard::OpenThread(thread.into()));
    }
}

/// `T5Activity.nativeNotificationsDenied`: the user refused the permission.
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_xjetouss_t5code_rust_T5Activity_nativeNotificationsDenied(
    _env: JNIEnv,
    _class: jni::objects::JClass,
) {
    keyboard_event(Keyboard::NotificationsDenied);
}

/// Calls a method of the activity (`T5Activity`); false when it has none, as with the plain
/// NativeActivity.
fn call_activity(
    env: &mut JNIEnv<'static>,
    activity: *mut ffi::ANativeActivity,
    name: &str,
    text: Option<&str>,
) -> bool {
    let object = unsafe { jni::objects::JObject::from_raw((*activity).clazz as jni::sys::jobject) };
    let result = match text {
        Some(text) => match env.new_string(text) {
            Ok(text) => env.call_method(&object, name, "(Ljava/lang/String;)V", &[(&text).into()]),
            Err(error) => Err(error),
        },
        None => env.call_method(&object, name, "()V", &[]),
    };
    if result.is_err() {
        let _ = env.exception_clear();
        return false;
    }
    true
}

/// Hands the keyboard's field its text and caret; false as with [`call_activity`].
fn set_field(
    env: &mut JNIEnv<'static>,
    activity: *mut ffi::ANativeActivity,
    name: &str,
    (text, caret): &(String, i32),
) -> bool {
    let object = unsafe { jni::objects::JObject::from_raw((*activity).clazz as jni::sys::jobject) };
    let result = env.new_string(text).and_then(|text| {
        env.call_method(
            &object,
            name,
            "(Ljava/lang/String;I)V",
            &[(&text).into(), JValue::Int(*caret)],
        )
    });
    if result.is_err() {
        let _ = env.exception_clear();
        return false;
    }
    true
}

const CAMERA: &str = "android.permission.CAMERA";

/// Whether the app may use the camera.
fn has_camera_permission(env: &mut JNIEnv<'static>, activity: *mut ffi::ANativeActivity) -> bool {
    let object = unsafe { JObject::from_raw((*activity).clazz as jni::sys::jobject) };
    let Ok(name) = env.new_string(CAMERA) else {
        return false;
    };
    let granted = env
        .call_method(
            &object,
            "checkSelfPermission",
            "(Ljava/lang/String;)I",
            &[(&name).into()],
        )
        .and_then(|value| value.i());
    let _ = env.exception_clear();
    matches!(granted, Ok(0))
}

/// Shows Android's camera permission dialog.
fn request_camera_permission(env: &mut JNIEnv<'static>, activity: *mut ffi::ANativeActivity) {
    let object = unsafe { JObject::from_raw((*activity).clazz as jni::sys::jobject) };
    let result = (|| -> jni::errors::Result<()> {
        let name = env.new_string(CAMERA)?;
        let names = env.new_object_array(1, "java/lang/String", &name)?;
        env.call_method(
            &object,
            "requestPermissions",
            "([Ljava/lang/String;I)V",
            &[(&names).into(), 7.into()],
        )?;
        Ok(())
    })();
    if result.is_err() {
        let _ = env.exception_clear();
    }
}

/// Scanning for the pairing QR code: waiting for the permission, then the camera.
enum Scanner {
    Off,
    /// Asked for the permission at this moment.
    Asking(std::time::Instant),
    On {
        camera: crate::camera::Camera,
        /// A frame is being decoded on another thread.
        decoding: bool,
        last_decode: std::time::Instant,
    },
}

fn run(glue: Arc<Glue>) {
    let looper = ThreadLooper::prepare();
    {
        *glue.looper.lock().unwrap() = looper.as_foreign().ptr().as_ptr() as usize;
        LOOPER.store(
            looper.as_foreign().ptr().as_ptr() as usize,
            std::sync::atomic::Ordering::Release,
        );
        glue.ready.notify_all();
    }
    let activity = glue.activity as *mut ffi::ANativeActivity;
    let data_dir = unsafe {
        let path = (*activity).internalDataPath;
        if path.is_null() {
            PathBuf::from("/data/local/tmp")
        } else {
            PathBuf::from(CStr::from_ptr(path).to_string_lossy().into_owned())
        }
    };
    let vm = unsafe { JavaVM::from_raw((*activity).vm as *mut jni::sys::JavaVM) }.ok();
    let vm: Option<&'static JavaVM> = vm.map(|vm| &*Box::leak(Box::new(vm)));
    let mut env = vm.and_then(|vm| vm.attach_current_thread_permanently().ok());

    let (dp, dark) = configuration(activity);
    let mut app = App::new(data_dir, dp, dark);
    let mut pixmap: Option<Pixmap> = None;
    // The text and caret the keyboard's field holds, to send it changes made here.
    let mut keyboard_text: Option<(String, i32)> = None;
    let mut scanner = Scanner::Off;
    let (decoded_sender, decoded) = std::sync::mpsc::channel::<Option<String>>();
    // Without a window (in the background) nothing needs the fast beat.
    let mut shown = false;
    // The chat on the screen, as `T5Watch` knows it.
    let mut open_thread = String::new();
    let mut frame_start = std::time::Instant::now();
    loop {
        // A fling waits only for what is left of a 120 Hz frame; `lock` holds it to the screen's rate.
        let timeout = if shown && app.flinging() {
            Duration::from_millis(8).saturating_sub(frame_start.elapsed())
        } else if shown && app.animating() {
            Duration::from_millis(16)
        } else if shown {
            Duration::from_millis(50)
        } else {
            Duration::from_millis(500)
        };
        let _ = looper.poll_once_timeout(timeout);
        frame_start = std::time::Instant::now();
        let mut shared = glue.shared.lock().unwrap();
        if shared.destroyed {
            break;
        }
        if shared.queue != 0 {
            process_input(
                shared.queue as *mut ffi::AInputQueue,
                &mut app,
                env.as_mut(),
            );
        }
        if std::mem::take(&mut shared.configuration_changed) {
            let (_, dark) = configuration(activity);
            app.set_dark(dark);
        }
        for event in std::mem::take(&mut *KEYBOARD.lock().unwrap()) {
            match event {
                Keyboard::Text(text, caret) => {
                    app.set_focused_text(&text);
                    app.set_focused_caret(caret);
                    let caret = app.focused_text().map_or(caret, |(_, caret)| caret);
                    keyboard_text = Some((text, caret));
                }
                Keyboard::Selection(caret) => {
                    app.set_focused_caret(caret);
                    // The caret as taken in: this event can come before its text does, and must
                    // not make the app send the old text back.
                    if let (Some(synced), Some((_, caret))) =
                        (keyboard_text.as_mut(), app.focused_text())
                    {
                        synced.1 = caret;
                    }
                }
                Keyboard::File(Some((path, name, mime))) => app.picked_file(&path, &name, &mime),
                Keyboard::File(None) => app.pick_failed(),
                Keyboard::Action => app.keyboard_action(),
                Keyboard::OpenThread(id) => app.open_thread(id),
                Keyboard::NotificationsDenied => app.notifications_denied(),
            }
        }
        for request in app.take_requests() {
            match request {
                Request::ShowKeyboard => {
                    let text = app.focused_text().unwrap_or_default();
                    let shown = env
                        .as_mut()
                        .is_some_and(|env| set_field(env, activity, "showInput", &text));
                    if shown {
                        keyboard_text = Some(text);
                    } else {
                        unsafe {
                            ffi::ANativeActivity_showSoftInput(
                                activity,
                                ffi::ANATIVEACTIVITY_SHOW_SOFT_INPUT_FORCED,
                            )
                        };
                    }
                }
                Request::HideKeyboard => {
                    keyboard_text = None;
                    let hidden = env
                        .as_mut()
                        .is_some_and(|env| call_activity(env, activity, "hideInput", None));
                    if !hidden {
                        unsafe { ffi::ANativeActivity_hideSoftInput(activity, 0) };
                    }
                }
                Request::SystemBars { dark } => {
                    if let Some(env) = env.as_mut() {
                        call_activity(
                            env,
                            activity,
                            "setSystemBars",
                            Some(if dark { "dark" } else { "light" }),
                        );
                    }
                }
                Request::StartCamera => {
                    let allowed = env
                        .as_mut()
                        .is_some_and(|env| has_camera_permission(env, activity));
                    if !allowed && let Some(env) = env.as_mut() {
                        request_camera_permission(env, activity);
                    }
                    scanner = Scanner::Asking(std::time::Instant::now());
                }
                Request::StopCamera => scanner = Scanner::Off,
                Request::StartWatch | Request::StopWatch => {
                    let name = if request == Request::StartWatch { "startWatch" } else { "stopWatch" };
                    if let Some(env) = env.as_mut() {
                        call_activity(env, activity, name, None);
                    }
                }
                Request::Copy(text) => {
                    if let Some(env) = env.as_mut() {
                        call_activity(env, activity, "copyText", Some(&text));
                    }
                }
                Request::OpenLink(url) => {
                    if let Some(env) = env.as_mut() {
                        call_activity(env, activity, "openLink", Some(&url));
                    }
                }
                Request::PickFiles => {
                    let opened = env
                        .as_mut()
                        .is_some_and(|env| call_activity(env, activity, "pickFiles", None));
                    if !opened {
                        app.pick_failed();
                    }
                }
                Request::Paste => {
                    if let Some(text) = env.as_mut().and_then(|env| clipboard_text(env, activity)) {
                        app.paste(&text);
                    }
                }
            }
        }
        // The camera: start once allowed, then preview and decode a frame every 250 ms.
        if let Scanner::Asking(since) = &scanner {
            let since = *since;
            if env
                .as_mut()
                .is_some_and(|env| has_camera_permission(env, activity))
            {
                match crate::camera::Camera::open() {
                    Ok(camera) => {
                        scanner = Scanner::On {
                            camera,
                            decoding: false,
                            last_decode: std::time::Instant::now(),
                        }
                    }
                    Err(error) => {
                        scanner = Scanner::Off;
                        app.camera_failed(&error);
                    }
                }
            } else if since.elapsed() > Duration::from_secs(60) {
                scanner = Scanner::Off;
                app.camera_failed(
                    "T5 Code may not use the camera. Allow it in Android's settings.",
                );
            }
        }
        if let Scanner::On {
            camera,
            decoding,
            last_decode,
        } = &mut scanner
        {
            while let Ok(text) = decoded.try_recv() {
                *decoding = false;
                if let Some(text) = text {
                    app.scanned(&text);
                }
            }
            if let Some(frame) = camera.frame() {
                if !*decoding && last_decode.elapsed() >= Duration::from_millis(250) {
                    *decoding = true;
                    *last_decode = std::time::Instant::now();
                    let copy = crate::qr::Frame {
                        width: frame.width,
                        height: frame.height,
                        luma: frame.luma.clone(),
                    };
                    let sender = decoded_sender.clone();
                    std::thread::spawn(move || {
                        let _ = sender.send(crate::qr::decode(&copy));
                    });
                }
                app.camera_frame(frame);
            }
        }
        // Text changed here (sent, pasted, typed on a hardware keyboard): tell the field.
        if let Some(synced) = &keyboard_text {
            let current = app.focused_text().unwrap_or_default();
            if &current != synced
                && env
                    .as_mut()
                    .is_some_and(|env| set_field(env, activity, "setInputText", &current))
            {
                keyboard_text = Some(current);
            }
        }
        let redraw = std::mem::take(&mut shared.redraw);
        shown = shared.window.is_some();
        app.set_shown(shown);
        let thread = app.visible_thread().unwrap_or_default();
        if thread != open_thread {
            open_thread = thread.to_owned();
            if let Some(env) = env.as_mut() {
                call_activity(env, activity, "setOpenThread", Some(&open_thread));
            }
        }
        if redraw {
            app.mark_dirty();
        }
        if app.tick()
            && let Some(window) = &shared.window
        {
            draw(window, &mut app, &mut pixmap, shared.content);
        }
    }
    app.set_shown(false);
    // The process can outlive this looper.
    let own = looper.as_foreign().ptr().as_ptr() as usize;
    let _ = LOOPER.compare_exchange(
        own,
        0,
        std::sync::atomic::Ordering::AcqRel,
        std::sync::atomic::Ordering::Relaxed,
    );
}

fn draw(
    window: &NativeWindow,
    app: &mut App,
    pixmap: &mut Option<Pixmap>,
    content: Option<(i32, i32, i32, i32)>,
) {
    let Ok(mut buffer) = window.lock(None) else {
        return;
    };
    let (width, height, stride) = (buffer.width(), buffer.height(), buffer.stride());
    if width == 0 || height == 0 {
        return;
    }
    if pixmap
        .as_ref()
        .is_none_or(|p| p.width() as usize != width || p.height() as usize != height)
    {
        *pixmap = Pixmap::new(width as u32, height as u32);
    }
    let Some(pixmap) = pixmap.as_mut() else {
        return;
    };
    let insets = match content {
        Some((_, top, _, bottom)) if bottom > top => Insets {
            top: top.max(0) as f32,
            bottom: (height as i32 - bottom).max(0) as f32,
        },
        _ => Insets::default(),
    };
    app.draw(pixmap, insets);
    let bits = buffer.bits() as *mut u8;
    let source = pixmap.data();
    for row in 0..height {
        unsafe {
            std::ptr::copy_nonoverlapping(
                source.as_ptr().add(row * width * 4),
                bits.add(row * stride * 4),
                width * 4,
            );
        }
    }
}

fn process_input(
    queue: *mut ffi::AInputQueue,
    app: &mut App,
    mut env: Option<&mut JNIEnv<'static>>,
) {
    loop {
        let mut event: *mut ffi::AInputEvent = null_mut();
        if unsafe { ffi::AInputQueue_getEvent(queue, &mut event) } < 0 || event.is_null() {
            break;
        }
        if unsafe { ffi::AInputQueue_preDispatchEvent(queue, event) } != 0 {
            continue;
        }
        let handled = unsafe { handle_event(event, app, env.as_deref_mut()) };
        unsafe { ffi::AInputQueue_finishEvent(queue, event, handled as i32) };
    }
}

unsafe fn handle_event(
    event: *mut ffi::AInputEvent,
    app: &mut App,
    env: Option<&mut JNIEnv<'static>>,
) -> bool {
    unsafe {
        match ffi::AInputEvent_getType(event) as u32 {
            ffi::AINPUT_EVENT_TYPE_MOTION => {
                let whole = ffi::AMotionEvent_getAction(event) as u32;
                let action = whole & ffi::AMOTION_EVENT_ACTION_MASK;
                let at = |finger: usize| {
                    (ffi::AMotionEvent_getX(event, finger), ffi::AMotionEvent_getY(event, finger))
                };
                let fingers = ffi::AMotionEvent_getPointerCount(event);
                let (x, y) = at(0);
                match action {
                    ffi::AMOTION_EVENT_ACTION_POINTER_DOWN => {
                        app.pinch_end(None);
                        app.pinch(at(0), at(1));
                    }
                    ffi::AMOTION_EVENT_ACTION_MOVE if fingers > 1 && app.pinch(at(0), at(1)) => {}
                    ffi::AMOTION_EVENT_ACTION_POINTER_UP => {
                        // The event still counts the finger that leaves.
                        let leaving = (whole & ffi::AMOTION_EVENT_ACTION_POINTER_INDEX_MASK)
                            >> ffi::AMOTION_EVENT_ACTION_POINTER_INDEX_SHIFT;
                        app.pinch_end((fingers == 2).then(|| at(usize::from(leaving == 0))));
                    }
                    ffi::AMOTION_EVENT_ACTION_DOWN => app.touch_down(x, y),
                    ffi::AMOTION_EVENT_ACTION_MOVE => app.touch_move(x, y),
                    ffi::AMOTION_EVENT_ACTION_UP => app.touch_up(x, y),
                    ffi::AMOTION_EVENT_ACTION_CANCEL => app.touch_cancel(),
                    _ => {}
                }
                true
            }
            ffi::AINPUT_EVENT_TYPE_KEY => {
                let action = ffi::AKeyEvent_getAction(event) as u32;
                let code = ffi::AKeyEvent_getKeyCode(event) as u32;
                if code == ffi::AKEYCODE_BACK {
                    // Answer the release only, as the system does.
                    return if action == ffi::AKEY_EVENT_ACTION_UP {
                        app.back()
                    } else {
                        app.can_go_back()
                    };
                }
                if action != ffi::AKEY_EVENT_ACTION_DOWN {
                    return false;
                }
                match code {
                    ffi::AKEYCODE_DPAD_LEFT => app.move_caret(false),
                    ffi::AKEYCODE_DPAD_RIGHT => app.move_caret(true),
                    ffi::AKEYCODE_DEL => app.backspace(),
                    ffi::AKEYCODE_ENTER | ffi::AKEYCODE_NUMPAD_ENTER => app.enter(),
                    _ => {
                        let meta = ffi::AKeyEvent_getMetaState(event);
                        let device = ffi::AInputEvent_getDeviceId(event);
                        // Ctrl+V on a hardware keyboard.
                        if code == ffi::AKEYCODE_V && meta as u32 & ffi::AMETA_CTRL_ON != 0 {
                            app.request_paste();
                            return true;
                        }
                        match env.and_then(|env| key_character(env, device, code as i32, meta)) {
                            Some(ch) => app.type_text(&ch.to_string()),
                            None => return false,
                        }
                    }
                }
                true
            }
            _ => false,
        }
    }
}

/// `KeyCharacterMap.load(device).get(code, meta)`: the character a key types, if any.
fn key_character(env: &mut JNIEnv<'static>, device: i32, code: i32, meta: i32) -> Option<char> {
    let result = (|| -> jni::errors::Result<i32> {
        let map = env
            .call_static_method(
                "android/view/KeyCharacterMap",
                "load",
                "(I)Landroid/view/KeyCharacterMap;",
                &[JValue::Int(device)],
            )?
            .l()?;
        env.call_method(
            &map,
            "get",
            "(II)I",
            &[JValue::Int(code), JValue::Int(meta)],
        )?
        .i()
    })();
    if result.is_err() {
        let _ = env.exception_clear();
    }
    let value = result.ok()?;
    // Dead keys (accents to combine) carry a flag bit; this simple input skips them.
    if value <= 0 || value & 0x8000_0000u32 as i32 != 0 {
        return None;
    }
    char::from_u32(value as u32).filter(|ch| !ch.is_control())
}

/// The clipboard's text, through `ClipboardManager`.
fn clipboard_text(
    env: &mut JNIEnv<'static>,
    activity: *mut ffi::ANativeActivity,
) -> Option<String> {
    let context = unsafe { JObject::from_raw((*activity).clazz as jni::sys::jobject) };
    let result = (|| -> jni::errors::Result<Option<String>> {
        let name = env.new_string("clipboard")?;
        let manager = env
            .call_method(
                &context,
                "getSystemService",
                "(Ljava/lang/String;)Ljava/lang/Object;",
                &[JValue::Object(&name)],
            )?
            .l()?;
        if manager.is_null() {
            return Ok(None);
        }
        let clip = env
            .call_method(
                &manager,
                "getPrimaryClip",
                "()Landroid/content/ClipData;",
                &[],
            )?
            .l()?;
        if clip.is_null() {
            return Ok(None);
        }
        let item = env
            .call_method(
                &clip,
                "getItemAt",
                "(I)Landroid/content/ClipData$Item;",
                &[JValue::Int(0)],
            )?
            .l()?;
        let text = env
            .call_method(
                &item,
                "coerceToText",
                "(Landroid/content/Context;)Ljava/lang/CharSequence;",
                &[JValue::Object(&context)],
            )?
            .l()?;
        if text.is_null() {
            return Ok(None);
        }
        let string = env
            .call_method(&text, "toString", "()Ljava/lang/String;", &[])?
            .l()?;
        let string: String = env.get_string(&JString::from(string))?.into();
        Ok(Some(string))
    })();
    // The context is the activity's own global reference: never delete it.
    std::mem::forget(context);
    match result {
        Ok(text) => text,
        Err(_) => {
            let _ = env.exception_clear();
            None
        }
    }
}
