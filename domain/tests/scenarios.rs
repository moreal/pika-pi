use pika_pi_domain::{Event, ResultId, Run, Task, TaskId, TaskState, WaitState};

#[test]
fn reassignment_fences_the_old_attempt_and_commit_is_terminal() {
    let mut task = Task::new(TaskId(7));
    let old = task.assign().unwrap();
    let current = task.assign().unwrap();

    assert!(!task.commit(TaskId(7), old, ResultId(19)));
    assert!(!task.commit(TaskId(8), current, ResultId(19)));
    assert!(task.commit(TaskId(7), current, ResultId(20)));
    assert!(!task.commit(TaskId(7), current, ResultId(21)));
    assert!(task.assign().is_none());
    assert!(!task.cancel());
    assert_eq!(
        task.state(),
        TaskState::Committed {
            attempt: current,
            result: ResultId(20)
        }
    );
}

#[test]
fn cancellation_revokes_the_current_attempt() {
    let mut task = Task::new(TaskId(7));
    let current = task.assign().unwrap();

    assert!(task.cancel());
    assert!(!task.commit(TaskId(7), current, ResultId(20)));
    assert!(task.assign().is_none());
    assert_eq!(task.state(), TaskState::Cancelled);
}

#[test]
fn matching_event_on_either_side_of_registration_wakes_one_turn() {
    let event = Event::Answer(7);
    for record_first in [true, false] {
        let mut run = Run::default();
        let cursor = run.cursor();
        if record_first {
            run.record(event);
        }
        assert!(run.register_wait(cursor, event));
        if !record_first {
            assert_eq!(
                run.state(),
                WaitState::Waiting {
                    after: cursor,
                    condition: event
                }
            );
            run.record(event);
        }
        let ready = run.state();
        run.record(Event::Deadline(8));
        assert_eq!(run.state(), ready);
        let wake = run.begin_next_turn().unwrap();
        assert_eq!(wake.event, event);
        assert!(run.begin_next_turn().is_none());
        assert!(!run.register_wait(cursor, event));
    }
}

#[test]
fn wait_ignores_events_at_or_before_cursor_and_unrelated_events() {
    let mut run = Run::default();
    let event = Event::ChildResult(7);
    run.record(event);
    let cursor = run.cursor();

    assert!(run.register_wait(cursor, event));
    run.record(Event::ChildResult(8));
    assert!(run.begin_next_turn().is_none());
    run.record(event);
    let wake = run.begin_next_turn().unwrap();
    assert!(wake.cursor > cursor);
    assert_eq!(wake.event, event);
}
