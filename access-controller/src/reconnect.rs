//! Pure Wi-Fi reconnect policy.
//!
//! `esp-radio`'s `start`/`stop`/`connect` calls are asynchronous: the call
//! returns before the driver has necessarily acted on it, and the shared
//! event set can coalesce or lose an edge. Polling `is_started`/
//! `is_connected` and progressing through explicit, bounded states makes the
//! policy independent of those timing details. The host DST suite drives this
//! module directly against a simulated driver with arbitrary delays and lost
//! events.

const POLL_MS: u32 = 200;
const START_TIMEOUT_MS: u64 = 5_000;
const STOP_TIMEOUT_MS: u64 = 3_000;
const CONNECT_TIMEOUT_MS: u64 = 10_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WifiCommand {
    ConfigureAndStart,
    Stop,
    Connect,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct WifiStatus {
    pub started: bool,
    pub connected: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    Boot,
    Starting { deadline_ms: u64 },
    Stopping { deadline_ms: u64, saw_started: bool },
    Connecting { deadline_ms: u64 },
    Connected,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WifiStep {
    pub wait_ms: u32,
    pub command: Option<WifiCommand>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WifiReconnect {
    state: State,
    failed_connect_attempts: u32,
}

impl WifiReconnect {
    pub fn new() -> Self {
        Self {
            state: State::Boot,
            failed_connect_attempts: 0,
        }
    }

    /// Advance the policy using the driver's current status. The caller must
    /// execute `step.command` (if any), wait `step.wait_ms`, and call `step`
    /// again. Commands are only issued on state transitions, never every poll.
    pub fn step(&mut self, now_ms: u64, status: WifiStatus) -> WifiStep {
        let wait = |command| WifiStep {
            wait_ms: POLL_MS,
            command,
        };
        if status.connected {
            self.failed_connect_attempts = 0;
            self.state = State::Connected;
            return wait(None);
        }
        match self.state {
            State::Boot => {
                self.failed_connect_attempts = 0;
                self.state = State::Starting {
                    deadline_ms: now_ms.saturating_add(START_TIMEOUT_MS),
                };
                wait(Some(WifiCommand::ConfigureAndStart))
            }
            State::Starting { deadline_ms } => {
                if status.started {
                    self.failed_connect_attempts = 0;
                    self.state = State::Connecting {
                        deadline_ms: now_ms.saturating_add(CONNECT_TIMEOUT_MS),
                    };
                    wait(Some(WifiCommand::Connect))
                } else if now_ms < deadline_ms {
                    wait(None)
                } else {
                    self.state = State::Stopping {
                        deadline_ms: now_ms.saturating_add(STOP_TIMEOUT_MS),
                        saw_started: status.started,
                    };
                    wait(Some(WifiCommand::Stop))
                }
            }
            State::Stopping {
                deadline_ms,
                saw_started,
            } => {
                let observed_stop = saw_started && !status.started;
                if observed_stop || now_ms >= deadline_ms {
                    self.failed_connect_attempts = 0;
                    self.state = State::Starting {
                        deadline_ms: now_ms.saturating_add(START_TIMEOUT_MS),
                    };
                    wait(Some(WifiCommand::ConfigureAndStart))
                } else {
                    wait(None)
                }
            }
            State::Connecting { deadline_ms } => {
                if !status.started {
                    self.failed_connect_attempts = 0;
                    self.state = State::Starting {
                        deadline_ms: now_ms.saturating_add(START_TIMEOUT_MS),
                    };
                    wait(Some(WifiCommand::ConfigureAndStart))
                } else if now_ms < deadline_ms {
                    wait(None)
                } else {
                    self.failed_connect_attempts = self.failed_connect_attempts.saturating_add(1);
                    if self.failed_connect_attempts < 2 {
                        self.state = State::Connecting {
                            deadline_ms: now_ms.saturating_add(CONNECT_TIMEOUT_MS),
                        };
                        wait(Some(WifiCommand::Connect))
                    } else {
                        self.failed_connect_attempts = 0;
                        self.state = State::Stopping {
                            deadline_ms: now_ms.saturating_add(STOP_TIMEOUT_MS),
                            saw_started: true,
                        };
                        wait(Some(WifiCommand::Stop))
                    }
                }
            }
            State::Connected => {
                self.failed_connect_attempts = 0;
                if status.started {
                    self.state = State::Connecting {
                        deadline_ms: now_ms.saturating_add(CONNECT_TIMEOUT_MS),
                    };
                    wait(Some(WifiCommand::Connect))
                } else {
                    self.state = State::Starting {
                        deadline_ms: now_ms.saturating_add(START_TIMEOUT_MS),
                    };
                    wait(Some(WifiCommand::ConfigureAndStart))
                }
            }
        }
    }
}

impl Default for WifiReconnect {
    fn default() -> Self {
        Self::new()
    }
}
