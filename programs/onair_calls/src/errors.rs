use anchor_lang::prelude::*;

#[error_code]
pub enum CallsError {
    #[msg("Program is paused")]
    Paused,
    #[msg("Not allowed")]
    Unauthorized,
    #[msg("Mode must be 0 (play) or 1 (real)")]
    BadMode,
    #[msg("Mint does not match the mode")]
    BadMint,
    #[msg("Amount must be above zero")]
    ZeroAmount,
    #[msg("Insufficient wallet balance")]
    InsufficientBalance,
    #[msg("Side must be 1 (yes) or 2 (no)")]
    BadSide,
    #[msg("Calls are locked for this window")]
    CallLocked,
    #[msg("Call is not in the right phase")]
    WrongPhase,
    #[msg("Too early")]
    TooEarly,
    #[msg("Wallet is excluded from trading")]
    Excluded,
    #[msg("A creator cannot call on their own stream")]
    OwnStream,
    #[msg("Holder-only call: coin balance below the threshold")]
    HolderGate,
    #[msg("Holder-only calls need a coin mint on the stream")]
    NoCoin,
    #[msg("House calls need a sealed window secret")]
    MissingSecret,
    #[msg("Verdict not ready")]
    VerdictNotReady,
    #[msg("Verdict does not match this call")]
    BadVerdict,
    #[msg("Verdict drand round does not match the call")]
    DrandMismatch,
    #[msg("Already claimed")]
    AlreadyClaimed,
    #[msg("Nothing to claim")]
    NothingToClaim,
    #[msg("Payouts would exceed the pool")]
    PoolExceeded,
    #[msg("Math overflow")]
    MathOverflow,
    #[msg("Missing onair_core accounts for exposure")]
    MissingCoreAccounts,
    #[msg("Missing Sentinel vault accounts")]
    MissingSentinelAccounts,
    #[msg("Sentinel accounts do not match")]
    BadSentinel,
    #[msg("Only the keeper may request Sentinel seeds")]
    SeedNotAllowed,
    #[msg("Ride is not active")]
    RideNotActive,
    #[msg("Ride already active on this stream")]
    RideAlreadyActive,
    #[msg("Riders are locked into the current rung")]
    RideLocked,
    #[msg("Ride account or rung call missing or wrong")]
    BadRide,
    #[msg("Nothing to cash out")]
    NothingToCashOut,
    #[msg("Session signer not authorized")]
    SessionInvalid,
    #[msg("Session expired")]
    SessionExpired,
    #[msg("Session spend cap reached")]
    SessionCapExceeded,
    #[msg("Session expiry out of range")]
    BadExpiry,
    #[msg("Fee recipient account does not match")]
    BadRecipient,
    #[msg("Escrow account does not match the treasury")]
    BadEscrow,
    #[msg("Missing onair_proof accounts to record the pot")]
    MissingProofAccounts,
    #[msg("House Grade R verdict needs the window sealed at open")]
    WindowMismatch,
    #[msg("No overturned dispute for this call, or the call already settled on the corrected outcome")]
    NotOverturned,
    #[msg("Nothing owed to this position from the dispute pool")]
    NothingOwed,
    #[msg("House calls settle only on a Grade R verdict")]
    HouseNeedsReplay,
    #[msg("A verdict exists for this call; it cannot void as stale")]
    VerdictInFlight,
    #[msg("House calls need the window commitment account")]
    WindowRequired,
    #[msg("Real-mode calls need the onair_proof resolver registry with enough staked resolvers")]
    TooFewResolvers,
    // ---- appended (audit fixes) ----
    #[msg("Ride stake is below the minimum")]
    RideStakeTooSmall,
    #[msg("Account cannot be closed yet: value or a dispute claim is still pending")]
    CloseNotReady,
    #[msg("Rent receiver does not match the account that paid the rent")]
    BadRentReceiver,
    #[msg("Not the program's upgrade authority")]
    NotUpgradeAuthority,
    // ---- appended (zero-residual round) ----
    #[msg("The house creator needs a posted bond to back its calls")]
    HouseBondRequired,
    #[msg("This house stream voided too many calls without revealing; it reopens after the cooloff")]
    HouseVoidRate,
    #[msg("The Real resolver pool stakes less than the per-call pot cap")]
    RealStakeTooLow,
    #[msg("The call's pool would exceed the Real per-call pot cap")]
    PotCapExceeded,
    #[msg("The riders of the busting call have not all claimed or closed yet")]
    RideClaimsOpen,
    #[msg("A dispute payout or penalty has not been swept to the pool remainder yet")]
    RemainderPending,
    #[msg("Not a house no-reveal void, or the penalty already ran")]
    NoPenalty,
    #[msg("Not the pinned ER validator")]
    BadValidator,
    #[msg("The call is not stale on the ER yet")]
    NotStale,
    #[msg("Stream label is too long")]
    LabelTooLong,
    // ---- appended (round 2) ----
    #[msg("The dispute remainder of this call was already swept; late claims are closed")]
    RemainderSwept,
    #[msg("An overturned verdict's Dispute account is required to sweep the remainder")]
    DisputeRequired,
    #[msg("The players of this house call reached its stake limit")]
    HouseCallCap,
    #[msg("This wallet reached its stake limit on this call")]
    WalletCap,
    #[msg("The rest of the house bond's headroom is kept for the next seed")]
    HouseHeadroom,
    #[msg("The stream's feed key cannot bet on its own stream")]
    FeedKeyBarred,
    #[msg("Parameter out of range")]
    BadParams,
}
