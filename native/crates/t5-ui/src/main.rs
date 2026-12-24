//! T5 Code's native interface: GPUI (GPU-drawn, as in Zed), no WebView, no JavaScript. The layout
//! and colours follow the web app (`apps/web`): the title bar with the Threads | Chats
//! toggle, the sidebar with the project folders, the chat and the composer
//! with the model, agent, effort and permission controls. Colours come from `t5-theme`, which
//! is generated from the web app's `index.css`; icons are the same Lucide set, embedded.
//!
//! This is the first slice of phase 3 in `native/PLAN.md`: the shell and its views. Live data
//! (threads, messages, providers) comes next over the server's WebSocket contract.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod assets;
mod composer;
mod extra_views;
mod local_views;
mod model_logos;
mod server;
mod split;
mod tabs;
mod text_input;
mod theme;
mod timeline;
mod usage_views;
mod views;

use gpui::{
    App, AppContext, Application, Bounds, TitlebarOptions, WindowBounds, WindowOptions, point, px,
    size,
};

fn main() {
    // `t5-ui --probe`: print what the server sends, without a window.
    if std::env::args().any(|arg| arg == "--probe") {
        let updates = server::start();
        let started = std::time::Instant::now();
        let mut opened: Option<String> = None;
        while started.elapsed() < std::time::Duration::from_secs(20) {
            if let Ok(update) = updates.recv_timeout(std::time::Duration::from_millis(200)) {
                match update {
                    server::Update::Status(text) => println!("status: {text}"),
                    server::Update::Connected => println!("connected"),
                    server::Update::Shell(shell) if opened.is_none() => {
                        // Open the newest thread's chat once, to check the chat stream.
                        if let Some(thread) = shell.threads.first() {
                            opened = Some(thread.id.clone());
                            server::send(server::Request::OpenChat(thread.id.clone()));
                            // A thread that does not exist: the server must refuse it as unknown,
                            // which shows the command itself decodes. Nothing runs.
                            server::send(server::Request::Send {
                                thread_id: "probe-missing-thread".into(),
                                text: "probe".into(),
                                attachments: serde_json::Value::Null,
                                model: None,
                            });
                        }
                        // A new thread on a provider that does not exist: the thread is made,
                        // its first message is refused, so no agent runs.
                        if std::env::args().any(|arg| arg == "--probe-create")
                            && let Some(project) = shell.projects.first()
                        {
                            opened.get_or_insert_with(String::new);
                            server::send(server::Request::CreateThread {
                                project_id: project.id.clone(),
                                text: "probe".into(),
                                attachments: serde_json::Value::Null,
                                model: serde_json::json!({
                                    "instanceId": "probe-missing-provider",
                                    "model": "probe-model"
                                }),
                                runtime_mode: "approval-required".into(),
                                interaction_mode: "default".into(),
                            });
                        }
                        println!(
                            "shell: {} projects, {} threads",
                            shell.projects.len(),
                            shell.threads.len()
                        );
                    }
                    server::Update::Chat(chat) => println!(
                        "chat: loaded {}, title {:?}, {} messages",
                        chat.loaded,
                        chat.title,
                        chat.messages.len()
                    ),
                    server::Update::Shell(shell) => println!(
                        "shell: {} projects, {} threads, first {:?}",
                        shell.projects.len(),
                        shell.threads.len(),
                        shell.threads.first().map(|thread| &thread.title)
                    ),
                    server::Update::Host(host) => println!("host: {host:?}"),
                    server::Update::Models(models) => println!(
                        "models: {} ({:?})",
                        models.len(),
                        models.iter().take(4).map(|m| m.label()).collect::<Vec<_>>()
                    ),
                    other => println!("{other:?}"),
                }
            }
        }
        server::shutdown();
        return;
    }
    Application::new()
        .with_assets(assets::Icons)
        .run(|cx: &mut App| {
            text_input::bind_keys(cx);
            let bounds = Bounds::centered(None, size(px(1280.), px(820.)), cx);
            let options = WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                titlebar: Some(TitlebarOptions {
                    title: Some("T5 Code".into()),
                    appears_transparent: true,
                    traffic_light_position: Some(point(px(12.), px(12.))),
                }),
                window_min_size: Some(size(px(720.), px(480.))),
                app_id: Some("t5-code".into()),
                ..Default::default()
            };
            let main = cx
                .open_window(options, |window, cx| {
                    cx.new(|cx| views::Workspace::new(window, cx))
                })
                .expect("open the T5 Code window");
            // Closing the main window quits (thread windows close with it), and stops a server
            // this app started.
            let main: gpui::AnyWindowHandle = main.into();
            cx.on_window_closed(move |cx| {
                if !cx
                    .windows()
                    .iter()
                    .any(|window| window.window_id() == main.window_id())
                {
                    cx.quit();
                }
            })
            .detach();
            cx.on_app_quit(|_| {
                server::shutdown();
                async {}
            })
            .detach();
            cx.activate(true);
        });
}
