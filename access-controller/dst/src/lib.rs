//! Host-only deterministic simulation tests for the access controller and
//! its protocol with the edge proxy.
//!
//! The actual test suite lives in `tests/reconnect_dst.rs`. It embeds
//! `access-controller/src/reconnect.rs` directly, so the state machine tested
//! on the host is the same code compiled into the firmware.
