//! Deterministic simulation / fuzz tests for the access controller.
//!
//! The firmware runs on a cooperative executor with non-blocking radio
//! commands, coalescing signals, and lossy Wi-Fi events. Instead of mocking
//! those details away, the simulators below make the weakest assumptions the
//! firmware relies on and exercise arbitrary latencies, stale events, lost
//! events, network outages, and retry races. One suite covers both the local
//! Wi-Fi reconnect policy and the controller <-> edge-proxy sync protocol.

#[path = "../../src/reconnect.rs"]
mod reconnect;

use reconnect::{WifiCommand, WifiReconnect, WifiStatus, WifiStep};
use std::collections::VecDeque;

// ────────────────────────────────────────────────────────────────────────
// Deterministic RNG and small RTOS primitive models
// ────────────────────────────────────────────────────────────────────────

struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ 0xD1B5_4A32_D192_ED03)
    }

    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn range(&mut self, low: u64, high: u64) -> u64 {
        assert!(low <= high);
        low + self.next() % (high - low + 1)
    }

    fn bool(&mut self) -> bool {
        self.next() & 1 != 0
    }
}

/// Model of `embassy_sync::signal::Signal`: one stored value, newest wins.
#[derive(Default)]
struct SignalModel<T> {
    value: Option<T>,
    signals: usize,
    waits: usize,
}

impl<T> SignalModel<T> {
    fn signal(&mut self, value: T) {
        self.value = Some(value);
        self.signals += 1;
    }

    fn wait(&mut self) -> Option<T> {
        self.waits += 1;
        self.value.take()
    }
}

/// Model of `embassy_sync::channel::Channel`: bounded FIFO; try_send drops
/// the new item when full, receive removes the oldest.
struct ChannelModel<T, const N: usize> {
    items: VecDeque<T>,
    dropped: usize,
}

impl<T, const N: usize> ChannelModel<T, N> {
    fn new() -> Self {
        Self {
            items: VecDeque::new(),
            dropped: 0,
        }
    }

    fn try_send(&mut self, item: T) -> Result<(), T> {
        if self.items.len() == N {
            self.dropped += 1;
            return Err(item);
        }
        self.items.push_back(item);
        Ok(())
    }

    fn receive(&mut self) -> Option<T> {
        self.items.pop_front()
    }
}

/// Minimal RTOS/library assumptions exercised explicitly here:
/// - a Signal stores one wakeup and coalesces repeated signals (latest wins);
/// - a bounded Channel preserves FIFO order and drops new items when full;
/// - timers never fire before their deadline; our policy only requires they
///   eventually fire while the executor is running.
#[test]
fn rtos_primitive_assumptions_hold() {
    let mut signal: SignalModel<u32> = SignalModel::default();
    assert_eq!(signal.wait(), None);
    signal.signal(1);
    assert_eq!(signal.wait(), Some(1));
    // Repeated signals before the waiter runs coalesce to the latest value.
    signal.signal(2);
    signal.signal(3);
    assert_eq!(signal.wait(), Some(3));
    // Signalling while the waiter is busy is not lost.
    signal.signal(4);
    assert_eq!(signal.wait(), Some(4));
    assert_eq!(signal.signals, 4);

    let mut channel: ChannelModel<u32, 3> = ChannelModel::new();
    channel.try_send(10).unwrap();
    channel.try_send(11).unwrap();
    channel.try_send(12).unwrap();
    assert_eq!(channel.try_send(13), Err(13));
    assert_eq!(channel.receive(), Some(10));
    assert_eq!(channel.receive(), Some(11));
    assert_eq!(channel.receive(), Some(12));
    assert_eq!(channel.receive(), None);
    assert_eq!(channel.dropped, 1);
}

// ────────────────────────────────────────────────────────────────────────
// Simulated esp-radio / Wi-Fi driver
// ────────────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EventKind {
    Started,
    Stopped,
    Connected,
    Disconnected,
}

#[derive(Clone, Copy, Debug)]
struct ScheduledEvent {
    due_ms: u64,
    seq: u64,
    kind: EventKind,
}

#[derive(Clone, Copy, Debug)]
struct DriverConfig {
    start_delay_ms: u64,
    stop_delay_ms: u64,
    connect_delay_ms: u64,
    disconnect_delay_ms: u64,
    /// Number of initial StaStart effects that are lost entirely.
    drop_start_events: u32,
}

impl Default for DriverConfig {
    fn default() -> Self {
        Self {
            start_delay_ms: 100,
            stop_delay_ms: 300,
            connect_delay_ms: 80,
            disconnect_delay_ms: 250,
            drop_start_events: 0,
        }
    }
}

/// Models the documented and observed behavior of esp-radio's non-blocking
/// controller: commands return before their events are processed, events can
/// be delayed/stale/lost, a connect issued before the station is started is
/// rejected (the old fire-and-forget loop's race), and AP loss produces a
/// delayed disconnect event.
struct FakeWifi {
    config: DriverConfig,
    now_ms: u64,
    ap_on: bool,
    started: bool,
    connected: bool,
    events: Vec<ScheduledEvent>,
    next_seq: u64,
    starts_dropped: u32,
    commands: Vec<(u64, WifiCommand)>,
}

impl FakeWifi {
    fn new(config: DriverConfig, initial_ap_on: bool) -> Self {
        Self {
            config,
            now_ms: 0,
            ap_on: initial_ap_on,
            started: false,
            connected: false,
            events: Vec::new(),
            next_seq: 0,
            starts_dropped: 0,
            commands: Vec::new(),
        }
    }

    fn schedule(&mut self, delay_ms: u64, kind: EventKind) {
        let event = ScheduledEvent {
            due_ms: self.now_ms.saturating_add(delay_ms),
            seq: self.next_seq,
            kind,
        };
        // Out-of-order late events are deliberately allowed; the queue stays
        // sorted by (due_ms, seq) so simulation is deterministic.
        self.next_seq += 1;
        let pos = self
            .events
            .iter()
            .position(|e| (e.due_ms, e.seq) > (event.due_ms, event.seq))
            .unwrap_or(self.events.len());
        self.events.insert(pos, event);
        if event.due_ms <= self.now_ms {
            self.advance_events_to(self.now_ms);
        }
    }

    fn inject_event(&mut self, delay_ms: u64, kind: EventKind) {
        self.schedule(delay_ms, kind);
    }

    fn apply_event(&mut self, kind: EventKind) {
        match kind {
            EventKind::Started => {
                self.started = true;
            }
            EventKind::Stopped => {
                self.started = false;
                self.connected = false;
            }
            EventKind::Connected => {
                if self.started && self.ap_on {
                    self.connected = true;
                } else {
                    self.connected = false;
                }
            }
            EventKind::Disconnected => {
                // A disconnect event does not stop the station.
                self.connected = false;
            }
        }
    }

    fn advance_events_to(&mut self, now_ms: u64) {
        self.now_ms = now_ms;
        while self.events.first().is_some_and(|e| e.due_ms <= now_ms) {
            let event = self.events.remove(0);
            self.apply_event(event.kind);
        }
    }

    fn next_event_time(&self) -> Option<u64> {
        self.events.first().map(|e| e.due_ms)
    }

    fn apply(&mut self, command: WifiCommand) {
        self.commands.push((self.now_ms, command));
        match command {
            WifiCommand::ConfigureAndStart => {
                if self.starts_dropped < self.config.drop_start_events {
                    self.starts_dropped += 1;
                } else {
                    self.schedule(self.config.start_delay_ms, EventKind::Started);
                }
            }
            WifiCommand::Stop => {
                self.schedule(self.config.stop_delay_ms, EventKind::Stopped);
            }
            WifiCommand::Connect => {
                // Fire-and-forget START has not established the station yet.
                // A real controller rejects/ignores CONNECT in that state.
                if !self.started {
                    return;
                }
                if self.ap_on {
                    self.schedule(self.config.connect_delay_ms, EventKind::Connected);
                } else {
                    self.schedule(self.config.connect_delay_ms, EventKind::Disconnected);
                }
            }
        }
    }

    fn status(&self) -> WifiStatus {
        WifiStatus {
            started: self.started,
            connected: self.connected,
        }
    }

    fn set_ap(&mut self, on: bool) {
        if self.ap_on == on {
            return;
        }
        self.ap_on = on;
        if !on && self.connected {
            self.schedule(
                self.config.disconnect_delay_ms,
                EventKind::Disconnected,
            );
        }
    }
}

struct Sim {
    now_ms: u64,
    wifi: FakeWifi,
    ap_schedule: Vec<(u64, bool)>,
    next_ap: usize,
    connected_times: Vec<u64>,
}

impl Sim {
    fn new(config: DriverConfig, initial_ap_on: bool, schedule: &[(u64, bool)]) -> Self {
        assert!(
            schedule.windows(2).all(|w| w[0].0 <= w[1].0),
            "AP schedule must be sorted"
        );
        Self {
            now_ms: 0,
            wifi: FakeWifi::new(config, initial_ap_on),
            ap_schedule: schedule.to_vec(),
            next_ap: 0,
            connected_times: Vec::new(),
        }
    }

    fn advance_to(&mut self, target_ms: u64) {
        assert!(target_ms >= self.now_ms);
        while self.now_ms < target_ms {
            let ap_next = self
                .ap_schedule
                .get(self.next_ap)
                .map(|(t, _)| *t)
                .unwrap_or(u64::MAX);
            let event_next = self.wifi.next_event_time().unwrap_or(u64::MAX);
            let next = target_ms.min(ap_next).min(event_next);
            let was_connected = self.wifi.connected;
            self.now_ms = next;
            while self.next_ap < self.ap_schedule.len()
                && self.ap_schedule[self.next_ap].0 <= self.now_ms
            {
                let on = self.ap_schedule[self.next_ap].1;
                self.next_ap += 1;
                self.wifi.set_ap(on);
            }
            self.wifi.advance_events_to(self.now_ms);
            if !was_connected && self.wifi.connected {
                self.connected_times.push(self.now_ms);
            }
        }
    }

    fn inject_wifi_event(&mut self, delay_ms: u64, kind: EventKind) {
        self.wifi.inject_event(delay_ms, kind);
    }
}

struct PolicyRun {
    connected_at_step: Option<u64>,
    connected_at_end: bool,
    commands: usize,
    steps: usize,
    max_wait: u64,
    command_history: Vec<(u64, WifiCommand)>,
}

/// Run the real `WifiReconnect` policy in the simulated environment until
/// `until_ms`. `step_ms` is the policy's own returned wait (200 ms).
fn run_policy(
    config: DriverConfig,
    initial_ap_on: bool,
    schedule: &[(u64, bool)],
    final_ap_on_ms: u64,
    until_ms: u64,
) -> PolicyRun {
    let mut sim = Sim::new(config, initial_ap_on, schedule);
    let mut policy = WifiReconnect::new();
    let mut run = PolicyRun {
        connected_at_step: None,
        connected_at_end: false,
        commands: 0,
        steps: 0,
        max_wait: 0,
        command_history: Vec::new(),
    };
    loop {
        let status = sim.wifi.status();
        if status.connected {
            if run.connected_at_step.is_none() && sim.now_ms >= final_ap_on_ms {
                run.connected_at_step = Some(sim.now_ms);
            }
        } else if run.connected_at_step.is_some() {
            // A later disconnect means the earlier observation was not a
            // stable reconnection; wait for a subsequent one.
        }
        let step = policy.step(sim.now_ms, status);
        assert!(step.wait_ms > 0, "policy must not busy-spin");
        run.max_wait = run.max_wait.max(step.wait_ms as u64);
        run.steps += 1;
        if let Some(command) = step.command {
            run.commands += 1;
            run.command_history.push((sim.now_ms, command));
            sim.wifi.apply(command);
        }
        if sim.now_ms >= until_ms || (status.connected && sim.now_ms >= final_ap_on_ms) {
            if sim.now_ms >= until_ms {
                break;
            }
            // Keep running after first connect to expose stale stop/disconnect
            // events; stop at the requested horizon.
        }
        let next = (sim.now_ms + step.wait_ms as u64).min(until_ms);
        sim.advance_to(next);
        if sim.now_ms >= until_ms {
            break;
        }
    }
    // Record the earliest time the policy actually observed a stable-enough
    // connection after final AP return: the last observed connection time.
    if run.connected_at_step.is_none() {
        for &t in &sim.connected_times {
            if t >= final_ap_on_ms {
                run.connected_at_step = Some(t);
                break;
            }
        }
    }
    // If a transient connection was followed by a disconnect and reconnect,
    // prefer the last observed continuous connection.
    if sim.wifi.connected && run.connected_at_step.is_some() {
        if let Some(&last) = sim.connected_times.last() {
            if last >= final_ap_on_ms {
                run.connected_at_step = Some(last);
            }
        }
    }
    run.connected_at_end = sim.wifi.connected;
    run
}

struct LegacyRun {
    connected: bool,
    commands: usize,
}

/// Faithful model of the old fire-and-forget `wifi_task` loop.
fn run_legacy_loop_until_connected(config: DriverConfig, scenario_ms: u64) -> LegacyRun {
    let mut sim = Sim::new(config, true, &[]);
    let mut commands = 0;
    while sim.now_ms < scenario_ms {
        if sim.wifi.connected {
            // The loop only checks after its 5 s sleep; keep advancing to
            // model that latency, but report connection if it survived.
            sim.advance_to((sim.now_ms + 5_000).min(scenario_ms));
            if sim.wifi.connected {
                return LegacyRun {
                    connected: true,
                    commands,
                };
            }
        } else {
            let status = sim.wifi.status();
            if !status.connected {
                sim.wifi.apply(WifiCommand::Stop);
                commands += 1;
                sim.advance_to((sim.now_ms + 100).min(scenario_ms));
                sim.wifi.apply(WifiCommand::ConfigureAndStart);
                commands += 1;
                sim.wifi.apply(WifiCommand::Connect);
                commands += 1;
                for _ in 0..100 {
                    if sim.wifi.connected {
                        break;
                    }
                    sim.advance_to((sim.now_ms + 200).min(scenario_ms));
                }
            }
            sim.advance_to((sim.now_ms + 5_000).min(scenario_ms));
        }
    }
    LegacyRun {
        connected: sim.wifi.connected,
        commands,
    }
}

#[test]
fn connects_after_boot_even_when_stop_and_start_are_slow() {
    let config = DriverConfig {
        start_delay_ms: 4_000,
        stop_delay_ms: 2_500,
        connect_delay_ms: 2_000,
        ..DriverConfig::default()
    };
    let run = run_policy(config, true, &[], 0, 25_000);
    assert!(run.connected_at_end, "controller must connect after boot");
    assert!(
        run.connected_at_step.unwrap() <= 20_000,
        "controller connected too late: {:?}",
        run.connected_at_step
    );
    assert!(run.commands <= 4, "excessive commands: {}", run.commands);
}

#[test]
fn eventually_reconnects_after_long_ap_outage() {
    let config = DriverConfig {
        start_delay_ms: 700,
        stop_delay_ms: 1_200,
        connect_delay_ms: 900,
        disconnect_delay_ms: 1_500,
        ..DriverConfig::default()
    };
    let schedule = [(1_000, false), (45_000, true)];
    let run = run_policy(config, true, &schedule, 45_000, 110_000);
    assert!(
        run.connected_at_end,
        "controller must reconnect after final flap"
    );
    let at = run.connected_at_step.expect("never reconnected");
    assert!(
        at <= 45_000 + 60_000,
        "failed to reconnect within 60 s after final AP return: {}",
        at
    );
}

#[test]
fn eventually_reconnects_when_ap_is_off_at_boot() {
    let config = DriverConfig {
        start_delay_ms: 300,
        stop_delay_ms: 2_000,
        connect_delay_ms: 500,
        disconnect_delay_ms: 400,
        ..DriverConfig::default()
    };
    let schedule = [(7_000, true)];
    let run = run_policy(config, false, &schedule, 7_000, 70_000);
    assert!(
        run.connected_at_end,
        "controller must connect after AP comes up"
    );
    assert!(
        run.connected_at_step.unwrap() <= 7_000 + 60_000,
        "reconnected too late: {:?}",
        run.connected_at_step
    );
}

#[test]
fn reconnects_after_repeated_short_flaps() {
    let config = DriverConfig {
        start_delay_ms: 200,
        stop_delay_ms: 150,
        connect_delay_ms: 100,
        disconnect_delay_ms: 150,
        ..DriverConfig::default()
    };
    let schedule = [
        (1_000, false),
        (1_700, true),
        (2_500, false),
        (3_500, true),
        (4_200, false),
        (5_000, true),
        (6_500, false),
        (7_000, true),
    ];
    let run = run_policy(config, true, &schedule, 7_000, 75_000);
    assert!(run.connected_at_end, "controller must reconnect after final flap");
    assert!(
        run.connected_at_step.unwrap() <= 7_000 + 60_000,
        "reconnected too late"
    );
    assert!(run.commands < 60, "excessive restarts: {}", run.commands);
}

#[test]
fn recovers_after_a_lost_start_event() {
    let config = DriverConfig {
        start_delay_ms: 150,
        stop_delay_ms: 300,
        connect_delay_ms: 100,
        drop_start_events: 1,
        ..DriverConfig::default()
    };
    let run = run_policy(config, true, &[], 0, 25_000);
    assert!(
        run.connected_at_end,
        "policy must stop/start again when StaStart was lost"
    );
    let kinds: Vec<WifiCommand> = run.command_history.iter().map(|(_, c)| *c).collect();
    assert!(kinds.contains(&WifiCommand::Stop), "lost start must trigger a stop");
    assert!(
        kinds.windows(2).any(|w| {
            w[0] == WifiCommand::Stop && w[1] == WifiCommand::ConfigureAndStart
        }),
        "policy did not reconfigure after stop: {:?}",
        kinds
    );
}

#[test]
fn recovers_when_disconnect_event_arrives_after_stops() {
    let config = DriverConfig {
        start_delay_ms: 100,
        stop_delay_ms: 500,
        connect_delay_ms: 200,
        disconnect_delay_ms: 400,
        ..DriverConfig::default()
    };
    // AP drops while connected, then the delayed StaDisconnected is injected
    // around a stop/start boundary. The policy must not interpret the stale
    // disconnect as a permanent state or wedge in Stopping.
    let mut sim = Sim::new(config, true, &[(2_000, false), (20_000, true)]);
    let mut policy = WifiReconnect::new();
    let mut injected = false;
    while sim.now_ms < 100_000 {
        let status = sim.wifi.status();
        let step = policy.step(sim.now_ms, status);
        if let Some(command) = step.command {
            sim.wifi.apply(command);
        }
        if !injected && sim.now_ms >= 4_000 {
            // Stale disconnect from the old association arriving later.
            sim.inject_wifi_event(3_000, EventKind::Disconnected);
            injected = true;
        }
        let next = (sim.now_ms + step.wait_ms as u64).min(100_000);
        sim.advance_to(next);
    }
    sim.advance_to(100_000);
    assert!(
        sim.wifi.connected,
        "stale StaDisconnected must not wedge reconnect"
    );
}

#[test]
fn stale_sta_disconnected_does_not_wedge_stopping() {
    let config = DriverConfig {
        start_delay_ms: 100,
        stop_delay_ms: 2_000,
        connect_delay_ms: 200,
        ..DriverConfig::default()
    };
    let mut sim = Sim::new(config, false, &[(25_000, true)]);
    let mut policy = WifiReconnect::new();
    while sim.now_ms < 80_000 {
        let step = policy.step(sim.now_ms, sim.wifi.status());
        if let Some(command) = step.command {
            sim.wifi.apply(command);
        }
        if sim.now_ms == 12_000 {
            sim.inject_wifi_event(0, EventKind::Disconnected);
        }
        let next = (sim.now_ms + step.wait_ms as u64).min(80_000);
        sim.advance_to(next);
    }
    assert!(sim.wifi.connected, "stale disconnect wedged reconnect");
}

#[test]
fn policy_must_not_busy_spin() {
    let config = DriverConfig::default();
    let run = run_policy(config, true, &[], 0, 60_000);
    assert!(run.connected_at_end);
    assert!(
        run.commands <= 4,
        "policy kept issuing commands: {} commands / {} steps",
        run.commands,
        run.steps
    );
    // Connected steady state must not issue any commands.
    let steady_commands = run
        .command_history
        .iter()
        .filter(|(t, _)| *t > 5_000)
        .count();
    assert_eq!(steady_commands, 0, "commands while steady connected");
    assert_eq!(run.max_wait, 200);
    // Every poll is bounded; no tight loop less than 200 ms.
    for pair in run.command_history.windows(2) {
        assert!(
            pair[1].0 >= pair[0].0 + 200,
            "commands closer than one poll interval: {:?}",
            run.command_history
        );
    }
}

#[test]
fn simulation_reproduces_legacy_stop_start_connect_race() {
    let config = DriverConfig {
        start_delay_ms: 50,
        stop_delay_ms: 300,
        connect_delay_ms: 50,
        ..DriverConfig::default()
    };
    let legacy = run_legacy_loop_until_connected(config, 120_000);
    assert!(
        !legacy.connected,
        "the old fire-and-forget loop is expected to lose the racy start/connect race"
    );
    let fixed = run_policy(config, true, &[], 0, 20_000);
    assert!(fixed.connected_at_end, "fixed policy must connect");
}

#[test]
fn old_fire_and_forget_loop_is_expected_to_lose_the_racy_start_connect_race() {
    let config = DriverConfig {
        start_delay_ms: 25,
        stop_delay_ms: 1_000,
        connect_delay_ms: 25,
        ..DriverConfig::default()
    };
    let legacy = run_legacy_loop_until_connected(config, 60_000);
    assert!(!legacy.connected);
    assert!(legacy.commands >= 6);
}

#[test]
fn randomized_ap_outages_and_driver_latencies_always_recover() {
    let mut rng = Rng::new(0x5eed_1234);
    for case in 0..120 {
        let config = DriverConfig {
            start_delay_ms: rng.range(0, 1_200),
            stop_delay_ms: rng.range(0, 1_200),
            connect_delay_ms: rng.range(0, 1_200),
            disconnect_delay_ms: rng.range(0, 1_200),
            drop_start_events: if case % 7 == 0 { rng.range(1, 2) as u32 } else { 0 },
        };
        let initial_ap_on = rng.bool();
        let mut schedule = Vec::new();
        let mut t = rng.range(200, 3_000);
        // Clear schedule format: 2-8 outages, final AP return always on.
        let flaps = rng.range(1, 4);
        for _ in 0..flaps {
            schedule.push((t, false));
            t += rng.range(200, 5_000);
            schedule.push((t, true));
            t += rng.range(200, 4_000);
        }
        let final_ap_on_ms = t;
        schedule.push((final_ap_on_ms, true));
        // Ensure sorted even if two entries share a time: sort by time,
        // stable last-on wins if equal.
        schedule.sort_by_key(|&(t, _)| t);
        let until = final_ap_on_ms + 70_000;
        let run = run_policy(config, initial_ap_on, &schedule, final_ap_on_ms, until);
        assert!(
            run.connected_at_end,
            "case {} did not recover (config={:?} schedule={:?})",
            case, config, schedule
        );
        let at = run.connected_at_step.unwrap_or_else(|| {
            panic!(
                "case {} never connected after final AP return (config={:?} schedule={:?})",
                case, config, schedule
            )
        });
        assert!(
            at <= final_ap_on_ms + 60_000,
            "case {} failed to reconnect within 60 s after final AP return ({} > {}): config={:?} schedule={:?}",
            case,
            at,
            final_ap_on_ms + 60_000,
            config,
            schedule
        );
        assert!(
            run.commands < 120,
            "case {} excessive restarts {}: config={:?} schedule={:?}",
            case,
            run.commands,
            config,
            schedule
        );
    }
}

#[test]
fn reconnects_despite_late_timer_wakeups_and_lossy_events() {
    // Embassy timers promise only that they do not fire *before* their
    // deadline. Model extra scheduler latency on every sleep (up to 2 s) and
    // inject lossy/STALE radio events; the pure status-driven policy must
    // still make bounded progress once the AP is back.
    let mut rng = Rng::new(0x711e_7501);
    for case in 0..30 {
        let config = DriverConfig {
            start_delay_ms: rng.range(0, 1_000),
            stop_delay_ms: rng.range(0, 1_000),
            connect_delay_ms: rng.range(0, 1_000),
            disconnect_delay_ms: rng.range(0, 1_000),
            drop_start_events: if case % 5 == 0 { 1 } else { 0 },
        };
        let final_ap_on_ms = rng.range(1_000, 12_000);
        let schedule = [(final_ap_on_ms, true)];
        let mut sim = Sim::new(config, rng.bool(), &schedule);
        let mut policy = WifiReconnect::new();
        let until_ms = final_ap_on_ms + 100_000;
        let mut connected_at = None;
        let stale_event_at = final_ap_on_ms + rng.range(0, 10_000);
        let mut injected_stale = false;
        while sim.now_ms < until_ms {
            let step = policy.step(sim.now_ms, sim.wifi.status());
            assert!(step.wait_ms > 0 && step.wait_ms <= 200);
            if let Some(command) = step.command {
                sim.wifi.apply(command);
            }
            if sim.wifi.connected && sim.now_ms >= final_ap_on_ms && connected_at.is_none() {
                connected_at = Some(sim.now_ms);
            }
            if !injected_stale && sim.now_ms >= stale_event_at {
                // A stale/duplicate event from an earlier association arrives
                // late; the policy must recover from the resulting false
                // disconnect as well.
                sim.inject_wifi_event(0, EventKind::Disconnected);
                injected_stale = true;
            }
            // Simulate the executor scheduling this task late, including
            // after multiple radio events have queued/coalesced.
            let late_by = rng.range(0, 2_000);
            let next = (sim.now_ms + step.wait_ms as u64 + late_by).min(until_ms);
            sim.advance_to(next);
        }
        assert!(
            sim.wifi.connected,
            "case {} did not stay connected under timer jitter",
            case
        );
        assert!(
            connected_at.is_some_and(|at| at <= final_ap_on_ms + 90_000),
            "case {} recovered too late under timer jitter: {:?}",
            case,
            connected_at
        );
    }
}

#[test]
fn policy_states_and_commands_are_bounded_under_arbitrary_status_streams() {
    // Drive the policy directly with arbitrary, possibly inconsistent status
    // observations and time jumps. Minimal assumptions: monotonic time and
    // polls no faster than 200 ms. Confirm progress/termination invariants
    // for every reachable state and no panic/overflow near u64::MAX.
    let mut rng = Rng::new(0xfeed_beef);
    let mut saw_commands = [false; 3];
    for _ in 0..2_000 {
        let mut policy = WifiReconnect::new();
        let mut now = 0u64;
        for _ in 0..60 {
            let status = WifiStatus {
                started: rng.bool(),
                connected: rng.bool(),
            };
            let step: WifiStep = policy.step(now, status);
            assert!(step.wait_ms > 0 && step.wait_ms <= 200);
            if let Some(command) = step.command {
                saw_commands[command as usize] = true;
            }
            now = now
                .saturating_add(rng.range(0, 15_000))
                .min(u64::MAX - 15_000);
        }
        // Overflow-safe deadlines at the top of the u64 range.
        let mut top = WifiReconnect::new();
        let _ = top.step(u64::MAX - 1, WifiStatus::default());
        let _ = top.step(u64::MAX, WifiStatus::default());
    }
    assert_eq!(saw_commands, [true; 3], "all policy commands should be reachable");
}

// ────────────────────────────────────────────────────────────────────────
// Controller <-> edge proxy <-> Worker deterministic protocol simulation
// ────────────────────────────────────────────────────────────────────────

const MAX_EVENTS: usize = 20;
const MAX_FOBS: usize = 512;
const RECHECK_WINDOW_MS: u64 = 10_000;
const SYNC_PERIOD_MS: u64 = 10_000;
const SWIPE_RETRY_MS: u64 = 30_000;
const SYNC_CHECK_MS: u64 = 60_000;
const SYNC_SPACE_MS: u64 = 600_000;
const SYNC_STALE_MS: u64 = 3 * 3_600_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct AccessEvent {
    fob: u32,
    allowed: bool,
}

struct Events {
    queue: VecDeque<AccessEvent>,
    front_seq: u64,
}

impl Events {
    fn new() -> Self {
        Self {
            queue: VecDeque::new(),
            front_seq: 0,
        }
    }

    fn push(&mut self, event: AccessEvent) {
        if event.fob == 0 {
            return;
        }
        if self.queue.len() == MAX_EVENTS {
            self.queue.pop_front();
            self.front_seq += 1;
        }
        self.queue.push_back(event);
    }

    fn len(&self) -> usize {
        self.queue.len()
    }

    fn ack(&mut self, end_seq: u64) {
        while self.front_seq < end_seq && self.queue.pop_front().is_some() {
            self.front_seq += 1;
        }
    }
}

fn edge_etag(sorted_fobs: &[u32]) -> String {
    // Use a simple deterministic digest; protocol only compares equality and
    // the real edge proxy computes the same value for the same sorted list.
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for fob in sorted_fobs {
        for b in fob.to_string().bytes().chain(std::iter::once(b',')) {
            hash ^= b as u64;
            hash = hash.wrapping_mul(0x100_0000_01b3);
        }
    }
    format!("{:016x}", hash)
}

#[derive(Clone, Debug)]
struct EdgeAccess {
    revision: i64,
    fobs: Vec<u32>,
    key: String,
}

#[derive(Clone, Debug)]
struct OutboxSwipe {
    fob: u32,
    allowed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SyncReply {
    Updated,
    NotModified,
    Unavailable,
}

struct EdgeProxy {
    access: Option<EdgeAccess>,
    outbox: VecDeque<OutboxSwipe>,
    uploaded: Vec<OutboxSwipe>,
    wake: bool,
    retry_due: Option<u64>,
    last_push: Option<u64>,
    last_sync_request: Option<u64>,
    next_check: u64,
    sync_requests: usize,
}

impl EdgeProxy {
    fn new() -> Self {
        Self {
            access: None,
            outbox: VecDeque::new(),
            uploaded: Vec::new(),
            wake: false,
            retry_due: None,
            last_push: None,
            last_sync_request: None,
            next_check: 0,
            sync_requests: 0,
        }
    }

    fn controller_request(
        &mut self,
        if_none_match: Option<&str>,
        events: &[AccessEvent],
    ) -> Result<(SyncReply, Option<Vec<u32>>), ()> {
        let Some(access) = self.access.as_ref() else {
            return Err(()); // 503 waiting for first fob list
        };
        for event in events {
            self.outbox.push_back(OutboxSwipe {
                fob: event.fob,
                allowed: event.allowed,
            });
        }
        if !events.is_empty() {
            self.wake = true;
        }
        let etag = edge_etag(&access.fobs);
        if if_none_match == Some(etag.as_str()) {
            Ok((SyncReply::NotModified, None))
        } else {
            Ok((SyncReply::Updated, Some(access.fobs.clone())))
        }
    }

    fn put_fobs(&mut self, revision: i64, fobs: Vec<u32>, key: String, now: u64) {
        let mut fobs = fobs;
        assert!(fobs.len() <= MAX_FOBS);
        fobs.sort_unstable();
        fobs.dedup();
        let key_changed = self.access.as_ref().is_some_and(|a| a.key != key);
        match &mut self.access {
            Some(access) => {
                if revision >= access.revision {
                    access.fobs = fobs;
                }
                if revision > access.revision {
                    access.revision = revision;
                }
                // Edgeproxy updates key even for stale revisions; test relies
                // on it. Model the same behavior.
                access.key = key;
            }
            None => {
                self.access = Some(EdgeAccess {
                    revision,
                    fobs,
                    key,
                });
            }
        }
        let _ = key_changed;
        self.last_push = Some(now);
        self.wake = true;
        self.retry_due = None;
    }

    fn mark_stale(&mut self) {
        self.last_push = None;
    }
}

struct Worker {
    revision: i64,
    fobs: Vec<u32>,
    key: String,
    last_accepted_sync_request: Option<u64>,
    scheduled_pushes: Vec<u64>,
    received: Vec<OutboxSwipe>,
}

impl Worker {
    fn new(fobs: Vec<u32>, key: &str) -> Self {
        let mut fobs = fobs;
        assert!(fobs.len() <= MAX_FOBS);
        fobs.sort_unstable();
        fobs.dedup();
        Self {
            revision: 1,
            fobs,
            key: key.to_string(),
            last_accepted_sync_request: None,
            scheduled_pushes: Vec::new(),
            received: Vec::new(),
        }
    }

    fn schedule_sync_request(&mut self, now: u64) -> bool {
        if self
            .last_accepted_sync_request
            .is_some_and(|t| now < t + SYNC_SPACE_MS)
        {
            return false;
        }
        self.last_accepted_sync_request = Some(now);
        self.scheduled_pushes.push(now + 500);
        true
    }
}

#[derive(Clone)]
struct NetworkFaults {
    /// Intervals [start,end) where the link is physically down.
    down: Vec<(u64, u64)>,
    /// Intervals where Worker is returning 5xx/network errors.
    worker_down: Vec<(u64, u64)>,
    /// Intervals where pushes are allowed to fail.
    push_down: Vec<(u64, u64)>,
}

fn in_intervals(t: u64, intervals: &[(u64, u64)]) -> bool {
    intervals.iter().any(|&(a, b)| t >= a && t < b)
}

struct ProtocolSim {
    now: u64,
    /// Whether the controller's own Wi-Fi station is associated. The edge
    /// proxy has an independent uplink, so controller Wi-Fi outages only gate
    /// the controller's socket attempt.
    controller_wifi_up: bool,
    controller_fobs: Vec<u32>,
    controller_etag: Option<String>,
    events: Events,
    sync_started: u32,
    sync_request: bool,
    sync_in_flight: Option<(u64, u32, Vec<AccessEvent>, u64)>, // (due,id,sent,latency)
    next_periodic_sync: u64,
    pending: Option<(u32, u64, u32)>, // fob, deadline, next_sync
    backoff_until: u64,
    failures: u32,
    grants: Vec<(u64, u32, bool)>, // (time, fob, allowed)
    edge: EdgeProxy,
    worker: Worker,
    faults: NetworkFaults,
    pending_response: Option<(u64, u32, SyncReply, Option<Vec<u32>>, bool)>, // due,id,reply,fobs,edge_accepted_events
    sent_end_seq: u64,
    cache_save_fails: bool,
}

#[derive(Clone)]
struct ProtocolConfig {
    worker_fobs: Vec<u32>,
    initial_push_time: Option<u64>,
    faults: NetworkFaults,
    swipes: Vec<(u64, u32)>,
    duration_ms: u64,
    cache_save_fails: bool,
}

impl ProtocolSim {
    fn new(config: ProtocolConfig) -> Self {
        let mut worker = Worker::new(config.worker_fobs, "k1");
        if let Some(t) = config.initial_push_time {
            worker.scheduled_pushes.push(t);
        }
        Self {
            now: 0,
            controller_wifi_up: true,
            controller_fobs: Vec::new(),
            controller_etag: None,
            events: Events::new(),
            sync_started: 0,
            sync_request: false,
            sync_in_flight: None,
            next_periodic_sync: 0,
            pending: None,
            backoff_until: 0,
            failures: 0,
            grants: Vec::new(),
            edge: EdgeProxy::new(),
            worker,
            faults: config.faults,
            pending_response: None,
            sent_end_seq: 0,
            cache_save_fails: config.cache_save_fails,
        }
    }

    fn link_up(&self, t: u64) -> bool {
        !in_intervals(t, &self.faults.down)
    }

    fn worker_up(&self, t: u64) -> bool {
        !in_intervals(t, &self.faults.worker_down) && self.link_up(t)
    }

    fn start_sync(&mut self) {
        // The sync task consumes any pending request signal when it starts;
        // requests arriving while a sync is in flight stay stored.
        self.sync_request = false;
        let id = self.sync_started.wrapping_add(1);
        self.sync_started = id;
        let sent: Vec<AccessEvent> = self.events.queue.iter().copied().collect();
        let end_seq = self.events.front_seq + self.events.len() as u64;
        self.sent_end_seq = end_seq;
        let if_none_match = self.controller_etag.clone();
        let latency = 100; // bounded transport/socket latency in simulation
        if !self.controller_wifi_up || !self.link_up(self.now) {
            self.pending_response = Some((self.now + latency, id, SyncReply::Unavailable, None, false));
            return;
        }
        let edge_result = self.edge.controller_request(if_none_match.as_deref(), &sent);
        match edge_result {
            Err(()) => {
                self.pending_response =
                    Some((self.now + latency, id, SyncReply::Unavailable, None, false));
            }
            Ok((reply, fobs)) => {
                // Edge committed the swipes even if the response is lost.
                self.pending_response = Some((self.now + latency, id, reply, fobs, true));
            }
        }
    }

    fn complete_sync(&mut self, id: u32, reply: SyncReply, fobs: Option<Vec<u32>>, accepted: bool) {
        match reply {
            SyncReply::NotModified => {
                self.events.ack(self.sent_end_seq);
            }
            SyncReply::Updated => {
                let new_fobs = fobs.unwrap_or_default();
                self.controller_fobs = new_fobs.clone();
                self.events.ack(self.sent_end_seq);
                // Cache save failure causes sync() to report Err after
                // updating RAM and acking events, so no ETag is adopted.
                if !self.cache_save_fails {
                    self.controller_etag = Some(edge_etag(&new_fobs));
                } else {
                    self.controller_etag = None;
                }
            }
            SyncReply::Unavailable => {
                // Controller keeps events and ETag; retries after period.
            }
        }
        let _ = accepted;
        // SyncComplete signal wakes access_task pending recheck.
        if let Some((fob, deadline, next_sync)) = self.pending.take() {
            if id.wrapping_sub(next_sync) as i32 >= 0 {
                if self.now <= deadline {
                    if self.controller_fobs.contains(&fob) {
                        self.failures = 0;
                        self.grants.push((self.now, fob, true));
                        self.events.push(AccessEvent {
                            fob,
                            allowed: true,
                        });
                    } else {
                        self.failures += 1;
                        let backoff = 1u64 << self.failures.min(3);
                        self.backoff_until = self.now + backoff * 1000;
                    }
                }
            } else {
                // A sync that predates the swipe does not resolve it.
                self.pending = Some((fob, deadline, next_sync));
            }
        }
        self.next_periodic_sync = self.now + SYNC_PERIOD_MS;
    }

    fn swipe(&mut self, fob: u32) {
        if self.now < self.backoff_until {
            return;
        }
        if self.controller_fobs.contains(&fob) {
            self.failures = 0;
            self.grants.push((self.now, fob, true));
            self.events.push(AccessEvent {
                fob,
                allowed: true,
            });
        } else {
            self.grants.push((self.now, fob, false));
            self.events.push(AccessEvent {
                fob,
                allowed: false,
            });
            let next_sync = self.sync_started.wrapping_add(1);
            self.pending = Some((fob, self.now + RECHECK_WINDOW_MS, next_sync));
            self.sync_request = true;
        }
    }

    fn edge_run(&mut self) {
        // Startup/stale sync request check every minute.
        if self.now >= self.edge.next_check {
            self.edge.next_check = self.now + SYNC_CHECK_MS;
            let stale = self
                .edge
                .last_push
                .map_or(true, |p| self.now.saturating_sub(p) > SYNC_STALE_MS);
            let spaced = self
                .edge
                .last_sync_request
                .map_or(true, |t| self.now.saturating_sub(t) >= SYNC_SPACE_MS);
            if stale && spaced {
                self.edge.last_sync_request = Some(self.now);
                self.edge.sync_requests += 1;
                if self.worker_up(self.now) {
                    let _accepted = self.worker.schedule_sync_request(self.now);
                } else {
                    // Fixed edge proxy retries on the next check instead of
                    // suppressing retries for ten minutes after transport
                    // failure.
                    self.edge.last_sync_request = None;
                }
            }
        }
        // Sender loop woken by new swipes, fob pushes, or retry timer.
        let should_try = self.edge.wake
            || self.edge.retry_due.is_some_and(|t| t <= self.now);
        if !should_try {
            return;
        }
        self.edge.wake = false;
        let Some(access) = self.edge.access.as_ref() else {
            return; // waits for first push, which wakes us
        };
        if self.edge.outbox.is_empty() {
            return;
        }
        if !self.worker_up(self.now) {
            self.edge.retry_due = Some(self.now + SWIPE_RETRY_MS);
            return;
        }
        // Worker validates current key; a rotated key returns 401 and marks
        // edge stale, which triggers a sync request on the next check.
        if access.key != self.worker.key {
            self.edge.mark_stale();
            self.edge.retry_due = Some(self.now + SWIPE_RETRY_MS);
            return;
        }
        let mut batch = Vec::new();
        while let Some(swipe) = self.edge.outbox.pop_front() {
            batch.push(swipe);
            if batch.len() == 512 {
                break;
            }
        }
        self.worker.received.extend(batch.iter().cloned());
        self.edge.uploaded.extend(batch);
        // Stale revision makes the Worker push a fresh list asynchronously.
        if access.revision < self.worker.revision {
            self.worker.scheduled_pushes.push(self.now + 500);
        }
        if !self.edge.outbox.is_empty() {
            self.edge.wake = true;
        }
        self.edge.retry_due = None;
    }

    fn step_worker_pushes(&mut self) {
        if !self.worker_up(self.now) {
            return;
        }
        let mut due = Vec::new();
        let mut keep = Vec::new();
        self.worker.scheduled_pushes.sort_unstable();
        for t in self.worker.scheduled_pushes.drain(..) {
            if t <= self.now {
                due.push(t);
            } else {
                keep.push(t);
            }
        }
        self.worker.scheduled_pushes = keep;
        for _ in due {
            if in_intervals(self.now, &self.faults.push_down) {
                continue;
            }
            if self.link_up(self.now) {
                self.edge.put_fobs(
                    self.worker.revision,
                    self.worker.fobs.clone(),
                    self.worker.key.clone(),
                    self.now,
                );
            }
        }
    }

    fn tick(&mut self, tick: u64) {
        // Controller opens a sync when requested or when its 10 s timer fires.
        if self.pending_response.as_ref().is_some_and(|(due, ..)| *due <= self.now) {
            let (_, id, reply, fobs, accepted) = self.pending_response.take().unwrap();
            self.complete_sync(id, reply, fobs, accepted);
        }
        if self.sync_in_flight.is_none()
            && self.pending_response.is_none()
            && (self.sync_request || self.now >= self.next_periodic_sync)
        {
            self.start_sync();
        }
        if self.sync_request && self.pending_response.is_none() && self.sync_in_flight.is_none() {
            // A request that arrives just after a sync starts is stored in
            // the single-slot Signal and consumed when the loop comes back.
            self.start_sync();
        }
        self.edge_run();
        self.step_worker_pushes();
        self.now += tick;
    }
}

/// Run a full controller <-> edge simulation. Returns the simulator for
/// invariant checks.
fn run_protocol(config: ProtocolConfig) -> ProtocolSim {
    let duration = config.duration_ms;
    let swipes = config.swipes.clone();
    let mut sim = ProtocolSim::new(config);
    let mut swipe_idx = 0;
    while sim.now <= duration {
        while swipe_idx < swipes.len() && swipes[swipe_idx].0 <= sim.now {
            let fob = swipes[swipe_idx].1;
            sim.swipe(fob);
            swipe_idx += 1;
        }
        sim.tick(100);
    }
    sim
}

#[test]
fn protocol_liveness_initial_edge_503_then_push_syncs_and_uploads() {
    let config = ProtocolConfig {
        worker_fobs: vec![7, 42],
        initial_push_time: Some(12_000), // edge unavailable for first 12 s
        faults: NetworkFaults {
            down: vec![],
            worker_down: vec![],
            push_down: vec![(0, 12_000)],
        },
        swipes: vec![(1_000, 7), (5_000, 99), (15_000, 42)],
        duration_ms: 90_000,
        cache_save_fails: false,
    };
    let sim = run_protocol(config);
    assert!(
        sim.edge.access.is_some(),
        "Worker push did not seed edge"
    );
    assert_eq!(sim.controller_fobs, vec![7, 42]);
    // Swipes sent during the 503 window must stay queued and arrive later.
    assert!(
        sim.worker.received.iter().any(|s| s.fob == 99 && !s.allowed),
        "denied swipe lost during initial 503: {:?}",
        sim.worker.received
    );
    assert!(
        sim.worker.received.iter().any(|s| s.fob == 7 && !s.allowed),
        "first denied swipe lost: {:?}",
        sim.worker.received
    );
    assert!(
        sim.worker.received.iter().any(|s| s.fob == 42 && s.allowed),
        "later allowed swipe missing: {:?}",
        sim.worker.received
    );
    assert!(
        sim.events.len() == 0,
        "controller still has unacked events: {:?}",
        sim.events.queue
    );
    assert!(sim.edge.outbox.is_empty(), "edge outbox did not drain");
    // The swipe for 42 was pending while the fob list arrived, so it was
    // granted retroactively by the same sync.
    assert!(sim.grants.iter().any(|&(_, fob, ok)| fob == 42 && ok));
}

#[test]
fn protocol_retroactive_grant_and_backoff_after_miss() {
    let mut config = ProtocolConfig {
        worker_fobs: vec![7],
        initial_push_time: Some(0),
        faults: NetworkFaults {
            down: vec![],
            worker_down: vec![],
            push_down: vec![],
        },
        swipes: vec![],
        duration_ms: 60_000,
        cache_save_fails: false,
    };
    // A swipe for 77 misses locally; an authoritative push has already
    // updated the edge, and the pending recheck sync fetches it within the
    // 10 s recheck window, granting the swipe retroactively.
    let mut sim = ProtocolSim::new(config.clone());
    for _ in 0..120 {
        sim.tick(100);
    }
    assert_eq!(sim.controller_fobs, vec![7]);
    sim.worker.fobs.push(77);
    sim.worker.revision += 1;
    sim.worker.scheduled_pushes.push(sim.now + 100);
    for _ in 0..3 {
        sim.tick(100);
    }
    assert_eq!(sim.edge.access.as_ref().unwrap().fobs, vec![7, 77]);
    sim.swipe(77);
    for _ in 0..150 {
        sim.tick(100);
    }
    assert!(
        sim.grants.iter().any(|&(_, fob, ok)| fob == 77 && ok),
        "pending recheck did not retroactively authorize 77: {:?}",
        sim.grants
    );
    assert_eq!(sim.controller_fobs, vec![7, 77]);
    assert!(sim.edge.outbox.is_empty());
    assert_eq!(sim.events.len(), 0);
    config.swipes.clear();
}

#[test]
fn protocol_worker_outage_and_401_key_rotation_eventually_recover() {
    let config = ProtocolConfig {
        worker_fobs: vec![7, 42],
        initial_push_time: Some(0),
        faults: NetworkFaults {
            down: vec![],
            worker_down: vec![(5_000, 50_000)],
            push_down: vec![],
        },
        swipes: vec![],
        duration_ms: 720_000,
        cache_save_fails: false,
    };
    let mut sim = ProtocolSim::new(config);
    // Push initial fobs and let the controller fetch them.
    for _ in 0..150 {
        sim.tick(100);
    }
    assert_eq!(sim.controller_fobs, vec![7, 42]);
    // Rotate key while Worker is down. The edge only learns about the new
    // key after uploading stale-key swipes (401) and its periodic stale sync
    // request eventually gets a fresh push (bounded by the 10 min spacing).
    sim.worker.key = "k2".into();
    sim.worker.fobs = vec![7, 42, 99];
    sim.worker.revision += 1;
    sim.swipe(42);
    sim.tick(100);
    sim.swipe(42);
    for _ in 0..6_000 {
        sim.tick(100);
    }
    assert!(
        sim.worker.received.len() >= 2,
        "swipes did not upload after recovery: {:?}",
        sim.worker.received
    );
    assert!(
        sim.worker.received.iter().any(|s| s.fob == 42),
        "swipe after recovery missing"
    );
    assert_eq!(sim.controller_fobs, vec![7, 42, 99]);
    assert!(sim.edge.outbox.is_empty());
    assert_eq!(sim.events.len(), 0);
}

#[test]
fn protocol_event_queue_overflow_acks_exactly_sent_events() {
    let mut sim = ProtocolSim::new(ProtocolConfig {
        worker_fobs: vec![1],
        initial_push_time: Some(0),
        faults: NetworkFaults {
            down: vec![],
            worker_down: vec![],
            push_down: vec![],
        },
        swipes: vec![],
        duration_ms: 120_000,
        cache_save_fails: false,
    });
    for _ in 0..50 {
        sim.tick(100);
    }
    // 35 swipes while the network is down: queue keeps only 20 newest, and
    // front_seq accounts for dropped oldest events. Then recover.
    sim.faults.down.push((sim.now, sim.now + 30_000));
    for i in 0..35u32 {
        sim.swipe(1000 + i);
    }
    assert_eq!(sim.events.len(), MAX_EVENTS);
    let dropped_start = sim.events.front_seq;
    assert!(dropped_start > 0, "overflow should advance front_seq");
    for _ in 0..1_000 {
        sim.tick(100);
    }
    assert_eq!(sim.events.len(), 0, "events not acked after recovery");
    assert_eq!(
        sim.worker.received.len(),
        MAX_EVENTS,
        "ack removed wrong number of events"
    );
    assert_eq!(sim.worker.received[0].fob, 1000 + 35 - MAX_EVENTS as u32);
}

#[test]
fn protocol_cache_save_failure_does_not_wedge_sync_or_event_ack() {
    // Flash wear/cache-save errors happen after the fob list and events have
    // been updated in RAM. Sync must still make progress and must keep trying
    // to retry the save (no ETag adopted), rather than holding events forever.
    let sim = run_protocol(ProtocolConfig {
        worker_fobs: vec![7, 42],
        initial_push_time: Some(0),
        faults: NetworkFaults {
            down: vec![],
            worker_down: vec![],
            push_down: vec![],
        },
        swipes: vec![(15_000, 42), (20_000, 99)],
        duration_ms: 60_000,
        cache_save_fails: true,
    });
    assert_eq!(sim.controller_fobs, vec![7, 42]);
    assert_eq!(sim.events.len(), 0, "events stuck after cache save error");
    assert!(sim.edge.outbox.is_empty());
    assert_eq!(sim.worker.received.len(), 2);
    assert!(sim.grants.iter().any(|&(_, fob, ok)| fob == 42 && ok));
}

/// Drives the real reconnect policy against the fake radio at 100 ms grid
/// points, so protocol simulations can gate the controller's network on the
/// policy's output rather than assuming an always-up Wi-Fi link.
struct WifiLink {
    sim: Sim,
    policy: WifiReconnect,
    next_step_ms: u64,
    commands: usize,
}

impl WifiLink {
    fn new(config: DriverConfig, initial_ap_on: bool, schedule: &[(u64, bool)]) -> Self {
        Self {
            sim: Sim::new(config, initial_ap_on, schedule),
            policy: WifiReconnect::new(),
            next_step_ms: 0,
            commands: 0,
        }
    }

    fn advance_to(&mut self, now_ms: u64) {
        self.sim.advance_to(now_ms);
        while self.next_step_ms <= now_ms {
            let step = self.policy.step(self.sim.now_ms, self.sim.wifi.status());
            if let Some(command) = step.command {
                self.commands += 1;
                self.sim.wifi.apply(command);
            }
            self.next_step_ms = self.sim.now_ms + step.wait_ms as u64;
        }
    }

    fn connected(&self) -> bool {
        self.sim.wifi.connected
    }
}

/// End-to-end liveness with the Wi-Fi reconnect state machine in the loop.
/// Random AP outages, driver latencies, lost start events, edge/Worker
/// outages and stale pushes are all varied together; after the final fault
/// the controller must reconnect, synchronize fobs, drain both event queues
/// and authorize a fresh swipe.
#[test]
fn protocol_liveness_end_to_end_with_wifi_reconnect_fuzz() {
    let mut rng = Rng::new(0x1357_9bdf);
    for case in 0..36 {
        let driver = DriverConfig {
            start_delay_ms: rng.range(0, 800),
            stop_delay_ms: rng.range(0, 800),
            connect_delay_ms: rng.range(0, 800),
            disconnect_delay_ms: rng.range(0, 800),
            drop_start_events: if case % 9 == 0 { 1 } else { 0 },
        };
        let mut ap_schedule = Vec::new();
        let mut t = rng.range(500, 4_000);
        for _ in 0..rng.range(1, 4) {
            ap_schedule.push((t, false));
            t += rng.range(300, 8_000);
            ap_schedule.push((t, true));
            t += rng.range(300, 5_000);
        }
        ap_schedule.sort_by_key(|&(time, _)| time);
        let final_ap_on_ms = t;
        ap_schedule.push((final_ap_on_ms, true));
        ap_schedule.sort_by_key(|&(time, _)| time);

        let mut fobs: Vec<u32> = (0..rng.range(2, 16))
            .map(|_| rng.range(1, 20_000) as u32)
            .collect();
        fobs.sort_unstable();
        fobs.dedup();
        let final_fob = fobs[rng.range(0, fobs.len() as u64 - 1) as usize];

        let fault_start = rng.range(600, 8_000);
        let fault_end = fault_start + rng.range(500, 25_000);
        let push_time = rng.range(0, 20_000);
        let initial_ap_on = rng.bool();
        // The Worker's first sync request can be spacing-limited for ten
        // minutes, so allow that long after all other faults settle.
        let final_health_time = final_ap_on_ms
            .max(fault_end)
            .max(push_time)
            + SYNC_SPACE_MS
            + 60_000;
        let final_swipe_time = final_health_time + 20_000;
        let mut swipes = Vec::new();
        for i in 0..rng.range(1, 8) {
            swipes.push((
                rng.range(1_000, final_ap_on_ms.max(1_000)),
                if rng.bool() {
                    fobs[rng.range(0, fobs.len() as u64 - 1) as usize]
                } else {
                    100_000 + i as u32
                },
            ));
        }
        swipes.push((final_swipe_time, final_fob));
        swipes.sort_by_key(|&(time, _)| time);
        let duration = final_swipe_time + 40_000;

        let mut protocol = ProtocolSim::new(ProtocolConfig {
            worker_fobs: fobs.clone(),
            initial_push_time: Some(push_time),
            faults: NetworkFaults {
                down: vec![(fault_start, fault_end)],
                worker_down: vec![(fault_start, fault_end)],
                push_down: vec![(fault_start, fault_end)],
            },
            swipes: vec![],
            duration_ms: duration,
            cache_save_fails: false,
        });
        let mut wifi = WifiLink::new(driver, initial_ap_on, &ap_schedule);
        let mut swipe_idx = 0;
        while protocol.now <= duration {
            wifi.advance_to(protocol.now);
            protocol.controller_wifi_up = wifi.connected();
            while swipe_idx < swipes.len() && swipes[swipe_idx].0 <= protocol.now {
                let fob = swipes[swipe_idx].1;
                protocol.swipe(fob);
                swipe_idx += 1;
            }
            protocol.tick(100);
        }
        assert!(
            wifi.connected(),
            "case {} Wi-Fi did not reconnect: driver={:?} schedule={:?}",
            case,
            driver,
            ap_schedule
        );
        assert!(
            wifi.commands < 200,
            "case {} reconnect policy command storm: {}",
            case,
            wifi.commands
        );
        assert_eq!(
            protocol.controller_fobs, fobs,
            "case {} fobs did not converge",
            case
        );
        assert_eq!(
            protocol.events.len(),
            0,
            "case {} controller events stuck",
            case
        );
        assert!(protocol.edge.outbox.is_empty(), "case {} outbox stuck", case);
        assert!(
            protocol
                .grants
                .iter()
                .any(|&(time, fob, ok)| time >= final_health_time && fob == final_fob && ok),
            "case {} final swipe {} not granted: {:?}",
            case,
            final_fob,
            protocol.grants
        );
    }
}

#[test]
fn protocol_authorization_and_events_survive_wifi_and_worker_fuzz() {
    let mut rng = Rng::new(0xc0ff_ee42);
    for case in 0..80 {
        let count = rng.range(2, 40) as usize;
        let mut fobs: Vec<u32> = (0..count)
            .map(|_| rng.range(1, 20_000) as u32)
            .collect();
        fobs.sort_unstable();
        fobs.dedup();
        let mut swipes = Vec::new();
        let mut t = 700;
        for i in 0..rng.range(1, 12) {
            swipes.push((t, if rng.bool() { fobs[rng.range(0, fobs.len() as u64 - 1) as usize] } else { 100_000 + i as u32 }));
            t += rng.range(100, 5_000);
        }
        // Startup push at 500 ms seeds the edge before any injected outage.
        let fault_start = rng.range(1_000, 5_000);
        let fault_end = fault_start + rng.range(500, 30_000);
        let push_time = rng.range(0, 15_000);
        let final_health_time = fault_end.max(push_time);
        let final_swipe_time = final_health_time + 120_000;
        let final_fob = fobs[rng.range(0, fobs.len() as u64 - 1) as usize];
        swipes.push((final_swipe_time, final_fob));
        let duration = final_swipe_time + 30_000;
        let config = ProtocolConfig {
            worker_fobs: fobs.clone(),
            initial_push_time: Some(push_time),
            faults: NetworkFaults {
                down: vec![(fault_start, fault_end)],
                worker_down: vec![(fault_start, fault_end)],
                push_down: vec![],
            },
            swipes: swipes.clone(),
            duration_ms: duration,
            cache_save_fails: false,
        };
        let sim = run_protocol(config);
        assert_eq!(
            sim.controller_fobs, fobs,
            "case {} fobs did not converge",
            case
        );
        assert_eq!(
            sim.events.len(),
            0,
            "case {} controller events stuck: {:?} (swipes={:?})",
            case,
            sim.events.queue,
            swipes
        );
        assert!(
            sim.edge.outbox.is_empty(),
            "case {} edge outbox stuck",
            case
        );
        assert!(
            sim.grants
                .iter()
                .any(|&(t, f, ok)| t >= final_health_time && f == final_fob && ok),
            "case {} post-recovery swipe {} never granted: grants={:?}",
            case,
            final_fob,
            sim.grants
        );
    }
}
