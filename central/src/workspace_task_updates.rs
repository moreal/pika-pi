use std::{convert::Infallible, sync::Arc, time::Duration};

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{
        IntoResponse, Sse,
        sse::{Event, KeepAlive},
    },
};
use futures_util::stream;
use sqlx::{PgPool, postgres::PgListener};
use tokio::{
    sync::{OnceCell, Semaphore, broadcast},
    task::JoinHandle,
    time::{Instant, sleep, timeout_at},
};

use crate::{Central, Reply, WorkspacePrincipal, check_identifier, workspace::require_issue};

type IssueScope = (String, String);
const TASK_CHANNEL: &str = "pika_issue_task_updates";
const NOTIFICATION_CHANNEL: &str = "pika_workspace_notification_updates";

#[derive(Clone)]
enum Update {
    Task(IssueScope),
    Notifications(String),
    Refresh,
}

enum Subscription {
    Issue(IssueScope),
    Workspace { account: Option<String> },
}

impl Subscription {
    fn signal(&self, update: Update) -> Option<&'static str> {
        match (self, update) {
            (Self::Workspace { account: Some(_) }, Update::Refresh) => Some("refresh-all"),
            (
                Self::Workspace {
                    account: Some(account),
                },
                Update::Notifications(changed),
            ) if *account == changed => Some("notifications"),
            (_, Update::Refresh) | (Self::Workspace { .. }, Update::Task(_)) => Some("refresh"),
            (Self::Issue(issue), Update::Task(changed)) if *issue == changed => Some("refresh"),
            _ => None,
        }
    }
}

pub(super) struct IssueTaskUpdates {
    relay: OnceCell<Relay>,
    connections: Arc<Semaphore>,
}

impl Default for IssueTaskUpdates {
    fn default() -> Self {
        Self {
            relay: OnceCell::new(),
            connections: Arc::new(Semaphore::new(256)),
        }
    }
}

struct Relay {
    messages: broadcast::Sender<Update>,
    task: JoinHandle<()>,
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Relay {
    async fn connect(pool: &PgPool) -> Result<Self, sqlx::Error> {
        let mut listener = PgListener::connect_with(pool).await?;
        listener
            .listen_all([TASK_CHANNEL, NOTIFICATION_CHANNEL])
            .await?;
        let (messages, _) = broadcast::channel(256);
        let sender = messages.clone();
        let task = tokio::spawn(async move {
            loop {
                match listener.try_recv().await {
                    Ok(Some(notification)) if notification.channel() == TASK_CHANNEL => {
                        if let Ok(scope) = serde_json::from_str(notification.payload()) {
                            let _ = sender.send(Update::Task(scope));
                        }
                    }
                    Ok(Some(notification)) if notification.channel() == NOTIFICATION_CHANNEL => {
                        let _ =
                            sender.send(Update::Notifications(notification.payload().to_owned()));
                    }
                    Ok(Some(_)) => {}
                    Ok(None) => {
                        let _ = sender.send(Update::Refresh);
                    }
                    Err(_) => {
                        let _ = sender.send(Update::Refresh);
                        sleep(Duration::from_secs(1)).await;
                    }
                }
            }
        });
        Ok(Self { messages, task })
    }
}

pub(super) async fn subscribe<Q>(
    State(central): State<Central<Q>>,
    Path(scope): Path<IssueScope>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&scope.0)?;
    check_identifier(&scope.1)?;
    require_issue(central.reviews.pool(), &scope.0, &scope.1).await?;
    subscribe_to(central, Subscription::Issue(scope)).await
}

pub(super) async fn subscribe_workspace<Q>(
    State(central): State<Central<Q>>,
    headers: HeaderMap,
) -> Reply {
    let account = match central.workspace_principal(&headers)? {
        WorkspacePrincipal::Account(identity) => Some(identity.key.clone()),
        _ => None,
    };
    subscribe_to(central, Subscription::Workspace { account }).await
}

async fn subscribe_to<Q>(central: Central<Q>, scope: Subscription) -> Reply {
    let Ok(permit) = central.task_updates.connections.clone().try_acquire_owned() else {
        return Ok(StatusCode::SERVICE_UNAVAILABLE.into_response());
    };
    let relay = central
        .task_updates
        .relay
        .get_or_try_init(|| Relay::connect(central.reviews.pool()))
        .await?;
    let receiver = relay.messages.subscribe();
    let deadline = Instant::now() + Duration::from_secs(55);
    let events = stream::unfold(
        (receiver, permit, scope, deadline, true),
        |(mut receiver, permit, scope, deadline, initial)| async move {
            let signal = if initial {
                scope.signal(Update::Refresh)?
            } else {
                loop {
                    let update = match timeout_at(deadline, receiver.recv()).await {
                        Ok(Ok(update)) => update,
                        Ok(Err(broadcast::error::RecvError::Lagged(_))) => Update::Refresh,
                        _ => return None,
                    };
                    if let Some(signal) = scope.signal(update) {
                        break signal;
                    }
                }
            };
            Some((
                Ok::<_, Infallible>(Event::default().data(signal)),
                (receiver, permit, scope, deadline, false),
            ))
        },
    );
    Ok((
        [
            ("cache-control", "no-store, no-transform"),
            ("x-accel-buffering", "no"),
        ],
        Sse::new(events).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))),
    )
        .into_response())
}
