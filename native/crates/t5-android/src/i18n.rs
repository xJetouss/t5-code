//! The phone's own words in English or German, picked in Settings. English is the key: `t`
//! returns the German text when German is on and the table has one, else the key itself.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

const LANGUAGE_FILE: &str = "language.txt";

static GERMAN: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Language {
    English,
    German,
}

impl Language {
    pub const ALL: [Language; 2] = [Self::English, Self::German];

    pub fn label(self) -> &'static str {
        match self {
            Self::English => "English",
            Self::German => "Deutsch",
        }
    }

    pub fn current() -> Self {
        if GERMAN.load(Ordering::Relaxed) { Self::German } else { Self::English }
    }

    pub fn set(self, data_dir: &Path) {
        GERMAN.store(self == Self::German, Ordering::Relaxed);
        let _ = std::fs::write(data_dir.join(LANGUAGE_FILE), if self == Self::German { "de" } else { "en" });
    }

    pub fn load(data_dir: &Path) {
        let saved = std::fs::read_to_string(data_dir.join(LANGUAGE_FILE)).unwrap_or_default();
        GERMAN.store(saved.trim() == "de", Ordering::Relaxed);
    }
}

pub fn t(english: &'static str) -> &'static str {
    if !GERMAN.load(Ordering::Relaxed) {
        return english;
    }
    german(english).unwrap_or(english)
}

/// As [`t`] for words that come from the connection.
pub fn translated(text: &str) -> &str {
    if !GERMAN.load(Ordering::Relaxed) {
        return text;
    }
    german(text).unwrap_or(text)
}

fn german(english: &str) -> Option<&'static str> {
    Some(match english {
        "Threads" => "Threads",
        "Chats" => "Chats",
        "Usage" => "Nutzung",
        "Settings" => "Einstellungen",
        "Language" => "Sprache",
        "Appearance" => "Darstellung",
        "Notifications" => "Benachrichtigungen",
        "Questions while you are away from the PC" => "Fragen, wenn du nicht am PC bist",
        "Notifications are off. To use them, allow them in Android's settings." => {
            "Benachrichtigungen sind aus. Erlaube sie in den Android-Einstellungen, um sie zu nutzen."
        }
        "Questions" => "Fragen",
        "The agent asks you something." => "Der Agent fragt dich etwas.",
        "Computer" => "Computer",
        "Addresses of the computer" => "Adressen des Computers",
        "If one can't be reached, the app takes the next. The top one comes first." => {
            "Geht eine nicht, nimmt die App die nächste. Die oberste kommt zuerst."
        }
        "Found on the computer" => "Am Computer gefunden",
        "Connected" => "Verbunden",
        "Checking …" => "Prüfe …",
        "Reachable" => "Erreichbar",
        "Not reachable now" => "Gerade nicht erreichbar",
        "Another computer" => "Anderer Computer",
        "IP or name" => "IP oder Name",
        "Add" => "Hinzufügen",
        "That is not an address. Examples: 192.168.1.20, 100.64.1.2:3773" => {
            "Das ist keine Adresse. Beispiele: 192.168.1.20, 100.64.1.2:3773"
        }
        "The computer can't be reached at any of its addresses." => {
            "Der Computer ist unter keiner seiner Adressen erreichbar."
        }
        "Another computer answers at this address." => "Unter dieser Adresse antwortet ein anderer Computer.",
        "Name" => "Name",
        "Address" => "Adresse",
        "Version" => "Version",
        "System" => "System",
        "Theme" => "Design",
        "Stock" => "Standard",
        "Like the computer" => "Wie der Computer",
        "Like this phone" => "Wie dieses Handy",
        "Light" => "Hell",
        "Dark" => "Dunkel",
        "Sign out of this computer" => "Von diesem Computer abmelden",
        "Write the first message." => "Schreib die erste Nachricht.",
        "Message" => "Nachricht",
        "Model" => "Modell",
        "Reasoning" => "Reasoning",
        "Permissions" => "Berechtigungen",
        "Context window" => "Kontextfenster",
        "Projects" => "Projekte",
        "New thread in" => "Neuer Thread in",
        "Thread" => "Thread",
        "Favorites" => "Favoriten",
        "Pinned" => "Angepinnt",
        "Show all projects" => "Alle Projekte zeigen",
        "Shown in the list" => "In der Liste gezeigt",
        "Open" => "Öffnen",
        "Settle" => "Abschließen",
        "Moves it to Settled, as on the computer." => "Verschiebt ihn zu Abgeschlossen, wie am Computer.",
        "Move back to active" => "Zurück zu aktiv",
        "It stays in the list until you settle it." => "Er bleibt in der Liste, bis du ihn abschließt.",
        "Used" => "Verbraucht",
        "Default" => "Standard",
        "Plan first" => "Erst planen",
        "Full access" => "Vollzugriff",
        "Supervised" => "Beaufsichtigt",
        "Auto-accept edits" => "Änderungen automatisch annehmen",
        "Ask before commands and file changes." => "Fragt vor Befehlen und Dateiänderungen.",
        "Auto-approve edits, ask before other actions." => "Änderungen automatisch, sonst fragen.",
        "Allow commands and edits without prompts." => "Befehle und Änderungen ohne Nachfrage erlauben.",
        "No model is available on the computer." => "Auf dem Computer ist kein Modell verfügbar.",
        "This model has no reasoning levels." => "Dieses Modell hat keine Reasoning-Stufen.",
        "More reasoning thinks longer before it answers and uses more of the limit." => {
            "Mehr Reasoning denkt länger nach und verbraucht mehr vom Limit."
        }
        "Everything the thread has said and read counts. When the window is full, the agent sums up the conversation and goes on." => {
            "Alles, was der Thread gesagt und gelesen hat, zählt. Ist das Fenster voll, fasst der Agent zusammen und macht weiter."
        }
        "How much of each limit is used. The line marks where even use would be by now." => {
            "Wie viel von jedem Limit verbraucht ist. Die Linie zeigt gleichmäßige Nutzung bis jetzt."
        }
        "This provider reports no limits." => "Dieser Provider meldet keine Limits.",
        "No provider on the computer reports usage limits." => "Kein Provider auf dem Computer meldet Limits.",
        "Reading limits from the computer …" => "Limits werden vom Computer gelesen …",
        "Refresh limits" => "Limits aktualisieren",
        "Refreshing …" => "Aktualisiere …",
        "No limits" => "Keine Limits",
        "Weekly" => "Wöchentlich",
        "New chat" => "Neuer Chat",
        "No chats yet." => "Noch keine Chats.",
        "Pick a model" => "Modell wählen",
        "No chat model yet. Start a local runtime or add an API provider on the computer." => {
            "Noch kein Chat-Modell. Starte eine lokale Engine oder füge am Computer einen API-Provider hinzu."
        }
        "No chat model yet. Start a local runtime (Settings, Local models) or add an API provider." => {
            "Noch kein Chat-Modell. Starte eine lokale Engine oder füge einen API-Provider hinzu."
        }
        "No messages yet." => "Noch keine Nachrichten.",
        "Loading the chat …" => "Chat wird geladen …",
        "Loading threads …" => "Threads werden geladen …",
        "Loading …" => "Lädt …",
        "Connecting …" => "Verbinde …",
        "Working …" => "Arbeitet …",
        "Working" => "Arbeitet",
        "Working for {}" => "Arbeitet seit {}",
        "Worked for {}" => "{} gearbeitet",
        "Ran" => "Ausgeführt",
        "Edited" => "Bearbeitet",
        "Searched files" => "Dateien durchsucht",
        "Searched the web" => "Im Web gesucht",
        "Error" => "Fehler",
        "Waiting for approval" => "Wartet auf Freigabe",
        "Compacting context" => "Kontext wird komprimiert",
        "Context compacted" => "Kontext komprimiert",
        "Context compaction failed" => "Komprimieren des Kontexts fehlgeschlagen",
        "Context compaction stopped" => "Komprimieren des Kontexts gestoppt",
        "This file could not be opened." => "Diese Datei konnte nicht geöffnet werden.",
        "Needs you" => "Braucht dich",
        "Done" => "Fertig",
        "Draft" => "Entwurf",
        "New thread" => "Neuer Thread",
        "No project" => "Kein Projekt",
        "No projects yet. Add one on your computer." => "Noch keine Projekte. Füge am Computer eines hinzu.",
        "Scan QR code" => "QR-Code scannen",
        "Paste link" => "Link einfügen",
        "Connect" => "Verbinden",
        "Scan the pairing QR code your computer shows." => "Scanne den Kopplungs-QR-Code, den dein Computer zeigt.",
        "This phone was signed out. Pair it again." => "Dieses Handy wurde abgemeldet. Kopple es erneut.",
        "A file is still uploading." => "Eine Datei wird noch hochgeladen.",
        "Remove the file that could not be uploaded." => "Entferne die Datei, die nicht hochgeladen werden konnte.",
        "The file is empty or can't be read." => "Die Datei ist leer oder nicht lesbar.",
        "Files can have up to 50 MB." => "Dateien dürfen höchstens 50 MB haben.",
        "A message can have up to 100 files." => "Eine Nachricht kann höchstens 100 Dateien haben.",
        "Upload failed." => "Hochladen fehlgeschlagen.",
        "Picture" => "Bild",
        "The picture could not be loaded." => "Das Bild konnte nicht geladen werden.",
        "This kind of file can't be shown here." => "Diese Art Datei kann hier nicht gezeigt werden.",
        "This file is not there (any more)." => "Diese Datei ist nicht (mehr) da.",
        "Thinking…" => "Denkt nach…",
        "Default leaves it to the model. Models without reasoning ignore the level." => "Standard überlässt es dem Modell. Modelle ohne Reasoning ignorieren die Stufe.",
        "Estimated from the text: the whole chat is sent with every message." => "Aus dem Text geschätzt: Mit jeder Nachricht geht der ganze Chat mit.",
        "Low" => "Niedrig",
        "Medium" => "Mittel",
        "High" => "Hoch",
        "Folders" => "Ordner",
        "Pictures" => "Bilder",
        "Files" => "Dateien",
        "This folder is empty." => "Dieser Ordner ist leer.",
        "Thinking" => "Denkt nach",
        "Pondering" => "Grübelt",
        "Mulling it over" => "Denkt darüber nach",
        "Connecting the dots" => "Verbindet die Punkte",
        "Reading the room" => "Liest die Lage",
        "Untangling" => "Entwirrt",
        "Sketching" => "Skizziert",
        "Brewing" => "Braut etwas zusammen",
        "Weighing options" => "Wägt Optionen ab",
        "Piecing it together" => "Setzt es zusammen",
        "Following the thread" => "Folgt dem Faden",
        "Tracing the code" => "Verfolgt den Code",
        "Noodling" => "Tüftelt",
        "Cooking" => "Kocht",
        "Crunching" => "Rechnet",
        "Spelunking" => "Taucht tief ein",
        "Percolating" => "Lässt es durchsickern",
        "Tinkering" => "Bastelt",
        "Assembling" => "Baut zusammen",
        "Distilling" => "Destilliert",
        "Mapping it out" => "Skizziert den Plan",
        "Drafting" => "Entwirft",
        "Cross-checking" => "Gleicht ab",
        "Lining things up" => "Bringt alles in Reihe",
        "Ruminating" => "Sinniert",
        "Deliberating" => "Überlegt",
        "Exploring" => "Erkundet",
        "Zeroing in" => "Kreist es ein",
        "Polishing" => "Poliert",
        "Running" => "Läuft",
        "Waiting" => "Wartet",
        "Waiting on you" => "Wartet auf dich",
        "Details" => "Details",
        "Stop" => "Stoppen",
        "Stopping …" => "Stoppt …",
        "Background work" => "Im Hintergrund",
        "Nothing runs in the background any more." => "Im Hintergrund läuft nichts mehr.",
        "Command" => "Befehl",
        "{} commands" => "{} Befehle",
        "Monitor" => "Monitor",
        "{} monitors" => "{} Monitore",
        "{} subagents" => "{} Subagenten",
        "Background task" => "Hintergrundaufgabe",
        "{} background tasks" => "{} Hintergrundaufgaben",
        "Pick an option above" => "Wähle oben eine Option",
        "Write your answer" => "Schreib deine Antwort",
        "Or write your own answer" => "Oder eigene Antwort schreiben",
        "This question still needs an answer." => "Diese Frage braucht noch eine Antwort.",
        "This question can no longer be answered." => "Diese Frage lässt sich nicht mehr beantworten.",
        "Sending …" => "Sendet …",
        "None of these" => "Nichts davon",
        "Note" => "Hinweis",
        "Tip" => "Tipp",
        "Important" => "Wichtig",
        "Warning" => "Warnung",
        "Caution" => "Vorsicht",
        "Answer" => "Antworten",
        "Answered" => "Beantwortet",
        "Next" => "Weiter",
        "Previous" => "Zurück",
        "Almost there" => "Fast geschafft",
        _ => return None,
    })
}
