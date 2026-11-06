//! Per-agent free/locked integer balances, kept in insertion order so iteration is deterministic.

use crate::fxhash::FxHashMap;
use std::sync::Arc;

/// Free and locked balance of one asset, in integer balance units.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Balance {
    /// Units available for new orders.
    pub free: i64,
    /// Units reserved by open orders.
    pub locked: i64,
}

/// Failure of an account operation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AccountError {
    /// Not enough free balance to lock.
    InsufficientBalance(String),
    /// Invalid amount or state.
    Invalid(String),
}

impl std::fmt::Display for AccountError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AccountError::InsufficientBalance(s) | AccountError::Invalid(s) => f.write_str(s),
        }
    }
}

impl std::error::Error for AccountError {}

#[derive(Clone, Debug, Default)]
struct Agent {
    /// `(asset, balance)` in insertion order (at most a handful of entries).
    entries: Vec<(Arc<str>, Balance)>,
}

/// Per-agent free/locked integer balances, kept in insertion order for deterministic iteration.
#[derive(Clone, Debug, Default)]
pub struct AccountBook {
    accounts: FxHashMap<i64, Agent>,
    /// Agent ids in insertion order.
    order: Vec<i64>,
}

impl AccountBook {
    /// Creates an empty book.
    pub fn new() -> Self {
        Self::default()
    }

    /// Opens a new account; `balances` are free amounts in insertion order.
    ///
    /// # Errors
    /// [`AccountError::Invalid`] when the agent already has an account.
    pub fn open(&mut self, agent_id: i64, balances: &[(Arc<str>, i64)]) -> Result<(), AccountError> {
        if self.accounts.contains_key(&agent_id) {
            return Err(AccountError::Invalid(format!(
                "agent {agent_id} already has an open account"
            )));
        }
        let entries = balances
            .iter()
            .map(|(a, f)| (a.clone(), Balance { free: *f, locked: 0 }))
            .collect();
        self.accounts.insert(agent_id, Agent { entries });
        self.order.push(agent_id);
        Ok(())
    }

    /// Whether `agent_id` has an account.
    pub fn has_account(&self, agent_id: i64) -> bool {
        self.accounts.contains_key(&agent_id)
    }

    /// Agent ids in insertion order.
    pub fn agent_ids(&self) -> &[i64] {
        &self.order
    }

    /// Mutable balance; creates the agent/asset entry at (0, 0) when absent.
    fn balance_mut(&mut self, agent_id: i64, asset: &Arc<str>) -> &mut Balance {
        if let std::collections::hash_map::Entry::Vacant(slot) = self.accounts.entry(agent_id) {
            slot.insert(Agent::default());
            self.order.push(agent_id);
        }
        let agent = self.accounts.get_mut(&agent_id).unwrap();
        let pos = agent
            .entries
            .iter()
            .position(|(a, _)| Arc::ptr_eq(a, asset) || **a == **asset);
        let pos = match pos {
            Some(p) => p,
            None => {
                agent.entries.push((asset.clone(), Balance::default()));
                agent.entries.len() - 1
            }
        };
        &mut agent.entries[pos].1
    }

    /// Free balance (creates the (0, 0) entry if absent).
    pub fn free(&mut self, agent_id: i64, asset: &Arc<str>) -> i64 {
        self.balance_mut(agent_id, asset).free
    }

    /// Locked balance of `asset`, creating a zero entry if absent.
    pub fn locked(&mut self, agent_id: i64, asset: &Arc<str>) -> i64 {
        self.balance_mut(agent_id, asset).locked
    }

    /// Read-only free balance without creating entries (0 if absent).
    pub fn peek_free(&self, agent_id: i64, asset: &str) -> i64 {
        self.peek(agent_id, asset).free
    }

    /// Read-only locked balance without creating entries (0 if absent).
    pub fn peek_locked(&self, agent_id: i64, asset: &str) -> i64 {
        self.peek(agent_id, asset).locked
    }

    fn peek(&self, agent_id: i64, asset: &str) -> Balance {
        self.accounts
            .get(&agent_id)
            .and_then(|a| a.entries.iter().find(|(n, _)| &**n == asset))
            .map(|(_, b)| *b)
            .unwrap_or_default()
    }

    /// Snapshot of `agent_id` (assets in insertion order); empty if the agent is unknown.
    pub fn snapshot(&self, agent_id: i64) -> Vec<(Arc<str>, Balance)> {
        self.accounts
            .get(&agent_id)
            .map(|a| a.entries.clone())
            .unwrap_or_default()
    }

    /// Moves `amount` from free to locked.
    ///
    /// # Errors
    /// [`AccountError::Invalid`] for a negative amount, [`AccountError::InsufficientBalance`] when
    /// the free balance is smaller than `amount`.
    pub fn lock(&mut self, agent_id: i64, asset: &Arc<str>, amount: i64) -> Result<(), AccountError> {
        let b = self.balance_mut(agent_id, asset);
        if amount < 0 {
            return Err(AccountError::Invalid("amount must not be negative".into()));
        }
        if b.free < amount {
            return Err(AccountError::InsufficientBalance(format!(
                "agent {agent_id} has {} free {asset}, cannot lock {amount}",
                b.free
            )));
        }
        b.free -= amount;
        b.locked += amount;
        Ok(())
    }

    /// Moves `amount` from locked back to free.
    ///
    /// # Errors
    /// [`AccountError::Invalid`] for a negative amount or when less than `amount` is locked.
    pub fn unlock(&mut self, agent_id: i64, asset: &Arc<str>, amount: i64) -> Result<(), AccountError> {
        let b = self.balance_mut(agent_id, asset);
        if amount < 0 {
            return Err(AccountError::Invalid("amount must not be negative".into()));
        }
        if b.locked < amount {
            return Err(AccountError::Invalid(format!(
                "agent {agent_id} has {} locked {asset}, cannot unlock {amount}",
                b.locked
            )));
        }
        b.locked -= amount;
        b.free += amount;
        Ok(())
    }

    /// Settles one side of a trade fill: debits `spend_*` and credits `receive_gross - fee`.
    ///
    /// # Errors
    /// Returns an [`AccountError`] if an amount is negative, the fee exceeds the gross amount received, or the balances cannot cover the spend.
    #[allow(clippy::too_many_arguments)]
    pub fn settle(
        &mut self,
        agent_id: i64,
        spend_asset: &Arc<str>,
        spend_from_locked: i64,
        spend_from_free: i64,
        receive_asset: &Arc<str>,
        receive_gross: i64,
        fee: i64,
    ) -> Result<(), AccountError> {
        if spend_from_locked < 0 || spend_from_free < 0 || receive_gross < 0 {
            return Err(AccountError::Invalid(
                "settle spend and gross amounts must not be negative".into(),
            ));
        }
        if fee > receive_gross {
            return Err(AccountError::Invalid(
                "fee must not exceed the gross amount received".into(),
            ));
        }
        let sb = self.balance_mut(agent_id, spend_asset);
        if sb.locked < spend_from_locked {
            return Err(AccountError::Invalid(format!(
                "agent {agent_id} has {} locked {spend_asset}, cannot spend {spend_from_locked}",
                sb.locked
            )));
        }
        if sb.free < spend_from_free {
            return Err(AccountError::Invalid(format!(
                "agent {agent_id} has {} free {spend_asset}, cannot spend {spend_from_free}",
                sb.free
            )));
        }
        sb.locked -= spend_from_locked;
        sb.free -= spend_from_free;
        self.balance_mut(agent_id, receive_asset).free += receive_gross - fee;
        Ok(())
    }
}
