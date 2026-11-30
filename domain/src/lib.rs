#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct TaskId(pub u64);

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct AttemptId(pub u64);

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct ResultId(pub u64);

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum TaskState {
    Pending,
    Active(AttemptId),
    Committed {
        attempt: AttemptId,
        result: ResultId,
    },
    Cancelled,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct Task {
    id: TaskId,
    state: TaskState,
}

impl Task {
    pub fn new(id: TaskId) -> Self {
        Self {
            id,
            state: TaskState::Pending,
        }
    }

    pub fn state(&self) -> TaskState {
        self.state
    }

    pub fn assign(&mut self) -> Option<AttemptId> {
        let attempt = match self.state {
            TaskState::Pending => AttemptId(1),
            TaskState::Active(current) => AttemptId(current.0.checked_add(1)?),
            TaskState::Committed { .. } | TaskState::Cancelled => return None,
        };
        self.state = TaskState::Active(attempt);
        Some(attempt)
    }

    pub fn commit(&mut self, task: TaskId, attempt: AttemptId, result: ResultId) -> bool {
        if task != self.id || self.state != TaskState::Active(attempt) {
            return false;
        }
        self.state = TaskState::Committed { attempt, result };
        true
    }

    pub fn cancel(&mut self) -> bool {
        match self.state {
            TaskState::Pending | TaskState::Active(_) => {
                self.state = TaskState::Cancelled;
                true
            }
            TaskState::Committed { .. } | TaskState::Cancelled => false,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Event {
    ChildResult(u64),
    Answer(u64),
    Deadline(u64),
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct Wake {
    pub cursor: usize,
    pub event: Event,
}

#[derive(Clone, Copy, Debug, Default, Eq, Hash, PartialEq)]
pub enum WaitState {
    #[default]
    Running,
    Waiting {
        after: usize,
        condition: Event,
    },
    Ready(Wake),
}

#[derive(Clone, Debug, Default, Eq, Hash, PartialEq)]
pub struct Run {
    events: Vec<Event>,
    consumed: usize,
    state: WaitState,
}

impl Run {
    pub fn state(&self) -> WaitState {
        self.state
    }

    pub fn cursor(&self) -> usize {
        self.events.len()
    }

    pub fn record(&mut self, event: Event) {
        self.events.push(event);
        if matches!(self.state, WaitState::Waiting { condition, .. } if event == condition) {
            self.state = WaitState::Ready(Wake {
                cursor: self.cursor(),
                event,
            });
        }
    }

    pub fn register_wait(&mut self, after: usize, condition: Event) -> bool {
        if self.state != WaitState::Running || !(self.consumed..=self.cursor()).contains(&after) {
            return false;
        }
        self.state = match self.events[after..]
            .iter()
            .position(|event| *event == condition)
        {
            Some(offset) => WaitState::Ready(Wake {
                cursor: after + offset + 1,
                event: condition,
            }),
            None => WaitState::Waiting { after, condition },
        };
        true
    }

    pub fn begin_next_turn(&mut self) -> Option<Wake> {
        let WaitState::Ready(wake) = self.state else {
            return None;
        };
        self.consumed = wake.cursor;
        self.state = WaitState::Running;
        Some(wake)
    }
}

pub mod artifacts;
pub mod implementation_follow_up;
pub mod project_sandbox;
pub mod project_skills;
pub mod trace_viewer;
