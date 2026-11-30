use std::collections::HashSet;
use std::hash::Hash;

use pika_pi_domain::{
    AttemptId, Event, ResultId, Run, Task, TaskId, TaskState, WaitState, Wake,
};

fn explore<State, Action>(
    initial: State,
    actions: &[Action],
    step: impl Fn(&State, &Action) -> Option<State>,
) -> (usize, usize)
where
    State: Clone + Eq + Hash,
{
    let mut seen = HashSet::from([initial.clone()]);
    let mut pending = vec![initial];
    let mut transitions = 0;
    while let Some(state) = pending.pop() {
        for action in actions {
            let Some(next) = step(&state, action) else {
                continue;
            };
            transitions += 1;
            if seen.insert(next.clone()) {
                pending.push(next);
            }
        }
    }
    (seen.len(), transitions)
}

const TASK: TaskId = TaskId(1);
const MAX_ATTEMPT: u64 = 3;

enum TaskAction {
    Assign,
    Commit(TaskId, AttemptId, ResultId),
    Cancel,
}

#[test]
fn every_reachable_task_state_preserves_the_fence_and_single_commit() {
    let mut actions = vec![TaskAction::Assign, TaskAction::Cancel];
    for task in [TASK, TaskId(2)] {
        for attempt in 0..=MAX_ATTEMPT + 1 {
            for result in [ResultId(1), ResultId(2)] {
                actions.push(TaskAction::Commit(task, AttemptId(attempt), result));
            }
        }
    }

    let (states, transitions) = explore(
        (Task::new(TASK), 0),
        &actions,
        |&(task, commits), action| {
            let mut next = task;
            let mut commits = commits;
            match *action {
                TaskAction::Assign => {
                    let expected = match task.state() {
                        TaskState::Pending => Some(AttemptId(1)),
                        TaskState::Active(AttemptId(MAX_ATTEMPT)) => return None,
                        TaskState::Active(AttemptId(previous)) => Some(AttemptId(previous + 1)),
                        TaskState::Cancelled | TaskState::Committed { .. } => None,
                    };
                    assert_eq!(next.assign(), expected);
                    assert_eq!(
                        next.state(),
                        expected.map_or(task.state(), TaskState::Active),
                    );
                }
                TaskAction::Commit(id, attempt, result) => {
                    let expected = id == TASK && task.state() == TaskState::Active(attempt);
                    let accepted = next.commit(id, attempt, result);
                    assert_eq!(accepted, expected, "{task:?} with {id:?} and {attempt:?}");
                    assert_eq!(
                        next.state(),
                        if expected {
                            TaskState::Committed { attempt, result }
                        } else {
                            task.state()
                        },
                    );
                    commits += usize::from(accepted);
                    assert!(commits <= 1, "a second result was committed for {task:?}");
                }
                TaskAction::Cancel => {
                    let expected =
                        matches!(task.state(), TaskState::Pending | TaskState::Active(_));
                    assert_eq!(next.cancel(), expected);
                    assert_eq!(
                        next.state(),
                        if expected {
                            TaskState::Cancelled
                        } else {
                            task.state()
                        }
                    );
                }
            }
            Some((next, commits))
        },
    );
    println!("Task: {states} reachable states, {transitions} action evaluations");
}

const MAX_EVENTS: usize = 3;
const EVENTS: [Event; 4] = [
    Event::ChildResult(1),
    Event::ChildResult(2),
    Event::Answer(1),
    Event::Deadline(1),
];

#[derive(Clone, Copy, Debug)]
enum WaitAction {
    Record(Event),
    Register(usize, Event),
    BeginNextTurn,
}

#[derive(Clone, Debug, Default, Eq, Hash, PartialEq)]
struct WaitHistory {
    events: Vec<Event>,
    requested: Option<(usize, Event)>,
    consumed: usize,
}

impl WaitHistory {
    fn earliest_match(&self) -> Option<Wake> {
        let (after, condition) = self.requested?;
        (1..=self.events.len())
            .filter(|&cursor| cursor > after && self.events[cursor - 1] == condition)
            .map(|cursor| Wake {
                cursor,
                event: condition,
            })
            .next()
    }
}

#[test]
fn every_reachable_wait_state_preserves_the_first_eligible_wakeup() {
    let mut actions = vec![WaitAction::BeginNextTurn];
    for event in EVENTS {
        actions.push(WaitAction::Record(event));
        for cursor in 0..=MAX_EVENTS + 1 {
            actions.push(WaitAction::Register(cursor, event));
        }
    }

    let (states, transitions) = explore(
        (Run::default(), WaitHistory::default()),
        &actions,
        |(run, history), &action| {
            let mut next = run.clone();
            let mut history = history.clone();
            match action {
                WaitAction::Record(event) => {
                    if history.events.len() == MAX_EVENTS {
                        return None;
                    }
                    next.record(event);
                    history.events.push(event);
                }
                WaitAction::Register(after, condition) => {
                    let expected = history.requested.is_none()
                        && (history.consumed..=history.events.len()).contains(&after);
                    assert_eq!(
                        next.register_wait(after, condition),
                        expected,
                        "{action:?} in {run:?}"
                    );
                    if expected {
                        history.requested = Some((after, condition));
                    }
                }
                WaitAction::BeginNextTurn => {
                    let expected = history.earliest_match();
                    assert_eq!(next.begin_next_turn(), expected, "{action:?} in {run:?}");
                    if let Some(wake) = expected {
                        assert!(wake.cursor > history.consumed);
                        history.requested = None;
                        history.consumed = wake.cursor;
                    }
                }
            }
            let expected = match (history.requested, history.earliest_match()) {
                (_, Some(wake)) => WaitState::Ready(wake),
                (Some((after, condition)), None) => WaitState::Waiting { after, condition },
                (None, None) => WaitState::Running,
            };
            assert_eq!(next.cursor(), history.events.len());
            assert_eq!(next.state(), expected, "{action:?} in {run:?}");
            Some((next, history))
        },
    );
    println!("Wait: {states} reachable states, {transitions} action evaluations");
}
