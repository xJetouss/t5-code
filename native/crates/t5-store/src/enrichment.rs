//! Repository identities as `ProjectEnrichmentService` hands them out
//! (`apps/server/src/project/ProjectEnrichmentService.ts`): a cache of one minute per workspace
//! root, the last identity a root had while a new lookup runs, lookups on worker threads, and a
//! change for every lookup that finishes, which shell streams turn into refresh snapshots.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;

/// `DEFAULT_SUCCESS_TTL`: a lookup that finished counts this long.
const SUCCESS_TTL: Duration = Duration::from_secs(60);
const CACHE_CAPACITY: usize = 512;
const MAX_PENDING: usize = 512;

/// What a workspace root's identity is right now (`peek`).
pub struct Available {
    pub repository_identity: Value,
    /// Whether a finished lookup that has not expired stands behind it.
    pub resolved: bool,
}

/// A lookup that finished (`ProjectEnrichmentChange`).
#[derive(Clone, Debug)]
pub struct Change {
    pub workspace_root: String,
    pub repository_identity: Value,
}

#[derive(Default)]
struct State {
    /// Finished lookups by root, with when they finished.
    resolved: HashMap<String, (Instant, Value)>,
    /// Insertion order of `resolved`, for its capacity.
    resolved_order: VecDeque<String>,
    /// `lastRepositoryIdentities`: the last non-null identity of each root.
    last: HashMap<String, Value>,
    last_order: VecDeque<String>,
    /// Roots with a lookup queued or running.
    pending: HashSet<String>,
    subscribers: Vec<Sender<Change>>,
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(|| Mutex::new(State::default()));

fn fresh(state: &State, root: &str) -> Option<Value> {
    state
        .resolved
        .get(root)
        .filter(|(at, _)| at.elapsed() < SUCCESS_TTL)
        .map(|(_, identity)| identity.clone())
}

/// `getAvailable`: the identity there is now, and a lookup when none is fresh.
pub fn get_available(workspace_root: &str) -> Available {
    let mut state = STATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let available = match fresh(&state, workspace_root) {
        Some(identity) => Available {
            repository_identity: identity,
            resolved: true,
        },
        None => Available {
            repository_identity: state
                .last
                .get(workspace_root)
                .cloned()
                .unwrap_or(Value::Null),
            resolved: false,
        },
    };
    if !available.resolved {
        request(&mut state, workspace_root);
    }
    available
}

/// `request`: queues a lookup unless one is fresh or already on its way.
fn request(state: &mut State, workspace_root: &str) {
    if state.pending.contains(workspace_root) || state.pending.len() >= MAX_PENDING {
        return;
    }
    state.pending.insert(workspace_root.to_owned());
    let root = workspace_root.to_owned();
    std::thread::spawn(move || {
        let identity = t5_forge::identity::resolve(&root).unwrap_or(Value::Null);
        let mut state = STATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.pending.remove(&root);
        remember(&mut state, &root, &identity);
        let change = Change {
            workspace_root: root,
            repository_identity: identity,
        };
        state
            .subscribers
            .retain(|subscriber| subscriber.send(change.clone()).is_ok());
    });
}

fn remember(state: &mut State, root: &str, identity: &Value) {
    if state.resolved.insert(root.to_owned(), (Instant::now(), identity.clone())).is_none() {
        state.resolved_order.push_back(root.to_owned());
    }
    while state.resolved.len() > CACHE_CAPACITY {
        match state.resolved_order.pop_front() {
            Some(oldest) => {
                state.resolved.remove(&oldest);
            }
            None => break,
        }
    }
    // `rememberRepositoryIdentity`: a null identity forgets the last one.
    state.last_order.retain(|known| known != root);
    state.last.remove(root);
    if identity.is_null() {
        return;
    }
    if state.last.len() >= CACHE_CAPACITY
        && let Some(oldest) = state.last_order.pop_front()
    {
        state.last.remove(&oldest);
    }
    state.last.insert(root.to_owned(), identity.clone());
    state.last_order.push_back(root.to_owned());
}

/// `invalidate`: the next read looks these roots up again and has no last identity meanwhile.
pub fn invalidate<'a>(workspace_roots: impl IntoIterator<Item = &'a str>) {
    let mut state = STATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    for root in workspace_roots {
        state.resolved.remove(root);
        state.resolved_order.retain(|known| known != root);
        state.last.remove(root);
        state.last_order.retain(|known| known != root);
    }
}

/// What a finished clone does in ws.ts: the resolver reads the folder afresh, then the root is
/// invalidated and looked up again, which finishes at once and is announced as a change.
pub fn refresh(workspace_root: &str) {
    t5_forge::identity::forget(workspace_root);
    let identity = t5_forge::identity::resolve(workspace_root).unwrap_or(Value::Null);
    let mut state = STATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    remember(&mut state, workspace_root, &identity);
    let change = Change {
        workspace_root: workspace_root.to_owned(),
        repository_identity: identity,
    };
    state
        .subscribers
        .retain(|subscriber| subscriber.send(change.clone()).is_ok());
}

/// `subscribeChanges`: every lookup that finishes from now on.
pub fn subscribe() -> Receiver<Change> {
    let (sender, receiver) = channel();
    STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .subscribers
        .push(sender);
    receiver
}
