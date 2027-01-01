//! The native half of `T5Watch`: asks the computer once for the questions due now.

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use jni::JNIEnv;
use jni::objects::{JClass, JObject, JString};
use t5_client::Session;
use t5_client::alerts::watch_questions;

use crate::i18n::{Language, t};

/// The computer needs about two seconds; Android ends a check in the background after a minute.
const LONGEST_CHECK: Duration = Duration::from_secs(10);

fn strings<'a>(env: &mut JNIEnv<'a>, items: &[&str]) -> jni::errors::Result<jni::objects::JObjectArray<'a>> {
    let array = env.new_object_array(items.len() as i32, "java/lang/String", JObject::null())?;
    for (index, item) in items.iter().enumerate() {
        let text = env.new_string(item)?;
        env.set_object_array_element(&array, index as i32, &text)?;
        env.delete_local_ref(text)?;
    }
    Ok(array)
}

/// `T5Watch.nativeLabels`: the notifications' texts in the app's language.
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_xjetouss_t5code_rust_T5Watch_nativeLabels<'a>(
    mut env: JNIEnv<'a>,
    _class: JClass<'a>,
    data_dir: JString<'a>,
) -> jni::sys::jobjectArray {
    if let Ok(dir) = env.get_string(&data_dir) {
        Language::load(Path::new(&String::from(dir)));
    }
    let labels = [t("Questions"), t("The agent asks you something.")];
    strings(&mut env, &labels).map_or(std::ptr::null_mut(), |array| array.into_raw())
}

/// `T5Watch.nativeCheck`: four strings for each question, or null when the computer can't be
/// reached. A session that no longer works has no questions.
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_xjetouss_t5code_rust_T5Watch_nativeCheck<'a>(
    mut env: JNIEnv<'a>,
    _class: JClass<'a>,
    data_dir: JString<'a>,
) -> jni::sys::jobjectArray {
    let Some(dir) = env.get_string(&data_dir).ok().map(|dir| PathBuf::from(String::from(dir))) else {
        return std::ptr::null_mut();
    };
    let Some(session) = std::fs::read_to_string(dir.join("session.txt"))
        .ok()
        .and_then(|text| Session::from_text(&text))
        .and_then(|session| crate::ui::addresses::load(&dir).reach(&session, None).ok())
    else {
        return std::ptr::null_mut();
    };
    let started = Instant::now();
    let first = RefCell::new(None);
    let ended = watch_questions(
        &session,
        || first.borrow().is_some() || started.elapsed() >= LONGEST_CHECK,
        |alerts| *first.borrow_mut() = Some(alerts),
    );
    let alerts = match (first.into_inner(), ended) {
        (Some(alerts), _) => alerts,
        (None, Ok(false)) => Vec::new(),
        _ => return std::ptr::null_mut(),
    };
    let items: Vec<&str> = alerts
        .iter()
        .flat_map(|alert| {
            [&alert.request_id, &alert.thread_id, &alert.thread_title, &alert.question].map(String::as_str)
        })
        .collect();
    strings(&mut env, &items).map_or(std::ptr::null_mut(), |array| array.into_raw())
}
