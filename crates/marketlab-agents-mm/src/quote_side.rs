//! One quoted side's request/report state machine. Anomalies in the report stream are only
//! counted in `warnings` (observation only).

use marketlab_core::types::{ExecutionReport, OrderStatus};

/// The kind of request awaiting an answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Request {
    /// A new order.
    Submit,
    /// An amendment.
    Amend,
    /// A cancellation.
    Cancel,
}

/// State of one quoted side.
#[derive(Clone, Debug, Default)]
pub struct QuoteSide {
    /// Exchange id of the tracked order.
    pub order_id: Option<i64>,
    /// Price confirmed by the exchange.
    pub confirmed_price: Option<i64>,
    /// Price of the request in flight.
    pub pending_price: Option<i64>,
    /// Request in flight, if any.
    pub request: Option<Request>,
    /// Highest order id seen for this side.
    pub newest_id: Option<i64>,
    /// Count of anomalous reports (diagnostic only).
    pub warnings: u64,
}

#[inline]
fn is_live(s: OrderStatus) -> bool {
    matches!(s, OrderStatus::Accepted | OrderStatus::PartiallyFilled)
}

#[inline]
fn is_gone(s: OrderStatus) -> bool {
    matches!(
        s,
        OrderStatus::Filled | OrderStatus::Expired | OrderStatus::Rejected | OrderStatus::Canceled
    )
}

impl QuoteSide {
    /// Whether a request awaits its answer.
    #[inline]
    pub fn inflight(&self) -> bool {
        self.request.is_some()
    }

    /// Whether `order_id` is not newer than the newest id seen on this side.
    #[inline]
    pub fn knows(&self, order_id: i64) -> bool {
        matches!(self.newest_id, Some(n) if order_id <= n)
    }

    /// Records that `request` was sent (at `price`, if any).
    pub fn send(&mut self, request: Request, price: Option<i64>) {
        self.request = Some(request);
        if price.is_some() {
            self.pending_price = price;
        }
    }

    /// Applies an execution report to the side.
    pub fn apply(&mut self, r: &ExecutionReport) {
        if self.order_id == Some(r.order_id) {
            self.apply_to_tracked(r);
        } else if !self.knows(r.order_id) {
            self.apply_to_new(r);
        }
        // else: stale, ignored silently
    }

    /// Whether the report answers the request in flight with a new order id.
    pub fn answers_new_order(&self, r: &ExecutionReport) -> bool {
        if self.order_id == Some(r.order_id) {
            return false;
        }
        if self.knows(r.order_id) {
            return false;
        }
        match r.replaces_order_id {
            Some(link) => self.request == Some(Request::Amend) && Some(link) == self.order_id,
            None => self.request == Some(Request::Submit),
        }
    }

    fn bump_newest(&mut self, id: i64) {
        if self.newest_id.is_none_or(|n| id > n) {
            self.newest_id = Some(id);
        }
    }

    fn apply_to_tracked(&mut self, r: &ExecutionReport) {
        match r.status {
            OrderStatus::Filled | OrderStatus::Expired => {
                if self.request == Some(Request::Submit) {
                    self.order_id = None;
                    self.confirmed_price = None;
                    self.bump_newest(r.order_id);
                } else {
                    self.retire(r.order_id);
                }
            }
            OrderStatus::Canceled => {
                if matches!(self.request, Some(Request::Amend) | Some(Request::Submit)) {
                    return;
                }
                if self.request != Some(Request::Cancel) {
                    self.warnings += 1;
                }
                self.retire(r.order_id);
            }
            OrderStatus::Rejected => {
                if matches!(self.request, Some(Request::Amend) | Some(Request::Cancel)) {
                    self.request = None;
                } else {
                    self.warnings += 1;
                }
            }
            OrderStatus::Amended => {
                if self.request == Some(Request::Amend) {
                    self.request = None;
                } else {
                    self.warnings += 1;
                }
            }
            OrderStatus::Accepted | OrderStatus::PartiallyFilled => {}
            OrderStatus::Triggered => self.warnings += 1,
        }
    }

    fn apply_to_new(&mut self, r: &ExecutionReport) {
        if let Some(link) = r.replaces_order_id {
            if self.request == Some(Request::Amend) && Some(link) == self.order_id {
                self.resolve_with_new_order(r);
            } else {
                self.warnings += 1;
            }
        } else if self.request == Some(Request::Submit) {
            self.resolve_with_new_order(r);
        } else if is_live(r.status) {
            self.warnings += 1;
            self.adopt(r.order_id);
        } else {
            self.warnings += 1;
        }
    }

    fn resolve_with_new_order(&mut self, r: &ExecutionReport) {
        if is_live(r.status) {
            self.adopt(r.order_id);
        } else if is_gone(r.status) {
            self.retire(r.order_id);
        } else {
            self.warnings += 1;
        }
    }

    fn adopt(&mut self, id: i64) {
        self.order_id = Some(id);
        if self.pending_price.is_some() {
            self.confirmed_price = self.pending_price;
        }
        self.request = None;
        self.newest_id = Some(id);
    }

    fn retire(&mut self, id: i64) {
        self.order_id = None;
        self.confirmed_price = None;
        self.pending_price = None;
        self.request = None;
        self.bump_newest(id);
    }
}
