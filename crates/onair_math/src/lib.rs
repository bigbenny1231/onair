#![no_std]
//! Pure integer math shared by Onair programs, services and tests. No floats on chain.
//! Each module is owned by one wave-1 agent; see docs/build/INTERFACES.md.
pub mod calls;  // parimutuel pools, fees, Ride index
pub mod perps;  // bounded turbo perps: knock-out, gain cap, borrow fee, mark ring
pub mod curve;  // Show Coin curve p = 1e-8 * s^1.6, graduation
pub mod vault;  // shares, NAV
