//! Agent types that are not built into the reader (an extension point of the reader).
//!
//! The reader knows the seven built-in types (strict validation). Any other
//! `type:` is accepted only if the caller passes a [`CustomAgentTypes`] that recognises it (in
//! practice the agent registry of `marketlab-host`); its `params` mapping is then kept raw
//! ([`CustomParams`]) and validated by the type's own validator. Without a registry (the
//! default `Config::from_yaml`) unknown types are rejected.

use anyhow::Result;
use serde_json::Value;

/// What the reader learns about a custom group from the type's validator.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CustomGroupInfo {
    /// Perpetual feed symbol whose prints (`REFERENCE_TRADES`) the agents of this group consume;
    /// the runner then hosts them with a reference-feed latency stream and publishes the feed.
    pub reference_feed_symbol: Option<String>,
}

/// The set of extra agent types a configuration may use.
pub trait CustomAgentTypes {
    /// Whether `type_name` is a registered non-built-in type.
    fn is_custom_type(&self, type_name: &str) -> bool;
    /// Every registered non-built-in type name (for error messages).
    fn custom_type_names(&self) -> Vec<String>;
    /// Validates the raw `params` mapping of a group of `type_name` (called at config load, with
    /// a clear error for bad or unknown keys) and returns what the reader needs to know.
    ///
    /// # Errors
    /// Returns an error if the input is malformed or fails validation; the message names the offending path or value.
    fn validate_custom_params(&self, type_name: &str, group_name: &str, params: &Value) -> Result<CustomGroupInfo>;
}

/// The `params` of a group of a custom type, as written in the YAML (JSON value of the mapping).
#[derive(Clone, Debug, PartialEq)]
pub struct CustomParams {
    /// Registered type name.
    pub type_name: String,
    /// Raw `params` mapping, validated by the type's own validator.
    pub params: Value,
    /// What the validator reported about the group.
    pub info: CustomGroupInfo,
}
