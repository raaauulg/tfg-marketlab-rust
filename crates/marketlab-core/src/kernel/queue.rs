//! Event queue: min-heap by `(time_ns, seq)`; `seq` is a global counter assigned at enqueue.
//! Payloads are pure data (`Payload`), stored in a slab so heap entries stay 24 bytes.

use super::actions::{Action, MarketEvent, SubmitOrder};
use crate::types::ExecutionReport;
use std::cmp::Ordering;
use std::collections::BinaryHeap;
use std::fmt;
use std::sync::Arc;

/// Sender id of messages created by the kernel itself.
pub const KERNEL_SENDER_ID: i64 = -1;
/// Recipient id of messages addressed to the exchange.
pub const EXCHANGE_RECIPIENT_ID: i64 = -2;
/// Recipient id of reference-feed ticks.
pub const FEED_RECIPIENT_ID: i64 = -3;
/// Recipient id of the initial-liquidity withdrawal event.
pub const WITHDRAWAL_RECIPIENT_ID: i64 = -4;

/// Message payloads. No closures, no references: the whole queue is `Clone`.
#[derive(Clone, Debug)]
pub enum Payload {
    /// Agent start-up callback (`on_start`).
    Start,
    /// A timer set by the recipient fires; carries the timer id.
    Timer(Arc<str>),
    /// An order submission on its way to the exchange.
    Submit {
        /// Agent that sent the order.
        agent_id: i64,
        /// The order request.
        action: Box<SubmitOrder>,
    },
    /// A cancel request on its way to the exchange.
    Cancel {
        /// Agent that sent the request.
        agent_id: i64,
        /// Symbol of the order.
        symbol: Arc<str>,
        /// Exchange-assigned order id.
        order_id: i64,
    },
    /// An amend request on its way to the exchange.
    Amend {
        /// Agent that sent the request.
        agent_id: i64,
        /// Symbol of the order.
        symbol: Arc<str>,
        /// Exchange-assigned order id.
        order_id: i64,
        /// New quantity in lots, if changed.
        new_quantity: Option<i64>,
        /// New limit price in ticks, if changed.
        new_price: Option<i64>,
    },
    /// An execution report for one of the recipient's orders.
    ExecutionReport(Box<ExecutionReport>),
    /// A market-data event for a subscriber.
    MarketData(MarketEvent),
    /// End of an L1 conflation interval: the held quote may be delivered.
    L1Flush {
        /// Symbol of the held quote.
        symbol: Arc<str>,
    },
    /// A print of a reference feed is due.
    FeedTick {
        /// Index of the feed in the kernel.
        feed: u32,
        /// Index of the print in the feed.
        index: u32,
    },
    /// The scheduled initial-liquidity withdrawal.
    Withdrawal {
        /// Agent whose resting orders are cancelled.
        owner_id: i64,
        /// Agent whose displayed size at the best prices is recorded.
        resting_agent_id: i64,
    },
    /// Actions injected from outside, applied as one callback of the recipient agent (see
    /// `Kernel::schedule_external`). Not logged.
    External(Vec<Action>),
}

/// A queued message: when, in which order, from whom, to whom and what.
#[derive(Clone, Debug)]
pub struct Message {
    /// Delivery instant in nanoseconds.
    pub time_ns: i64,
    /// Global enqueue counter; breaks ties between messages of the same instant.
    pub seq: i64,
    /// Sender (an agent id or one of the reserved negative ids).
    pub sender_id: i64,
    /// Recipient (an agent id or one of the reserved negative ids).
    pub recipient_id: i64,
    /// Message content.
    pub payload: Payload,
}

/// Error returned when a message is scheduled before the current time.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TimeTravelError {
    /// Requested delivery instant.
    pub requested_ns: i64,
    /// Current queue time.
    pub current_ns: i64,
}

impl fmt::Display for TimeTravelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "cannot schedule at {} ns: queue time is already {} ns",
            self.requested_ns, self.current_ns
        )
    }
}
impl std::error::Error for TimeTravelError {}

#[derive(Clone, Copy, Debug)]
struct Entry {
    time_ns: i64,
    seq: i64,
    slot: u32,
}

impl PartialEq for Entry {
    fn eq(&self, o: &Self) -> bool {
        self.time_ns == o.time_ns && self.seq == o.seq
    }
}
impl Eq for Entry {}
impl PartialOrd for Entry {
    fn partial_cmp(&self, o: &Self) -> Option<Ordering> {
        Some(self.cmp(o))
    }
}
impl Ord for Entry {
    /// Reversed so that `BinaryHeap` (a max-heap) pops the smallest `(time_ns, seq)`.
    fn cmp(&self, o: &Self) -> Ordering {
        (o.time_ns, o.seq).cmp(&(self.time_ns, self.seq))
    }
}

/// Min-heap of messages ordered by `(time_ns, seq)`.
#[derive(Clone, Debug, Default)]
pub struct EventQueue {
    heap: BinaryHeap<Entry>,
    slab: Vec<Option<Message>>,
    free: Vec<u32>,
    next_seq: i64,
    current_ns: i64,
}

impl EventQueue {
    /// Creates an empty queue at time 0.
    pub fn new() -> Self {
        Self::default()
    }

    /// Enqueues a message; returns its `seq`. `time_ns < current_time_ns` is a time-travel error,
    /// `time_ns == current_time_ns` is legal.
    ///
    /// # Errors
    /// Returns [`TimeTravelError`] if `time_ns` is earlier than the current time of the queue.
    pub fn schedule(
        &mut self,
        time_ns: i64,
        sender_id: i64,
        recipient_id: i64,
        payload: Payload,
    ) -> Result<i64, TimeTravelError> {
        if time_ns < self.current_ns {
            return Err(TimeTravelError {
                requested_ns: time_ns,
                current_ns: self.current_ns,
            });
        }
        let seq = self.next_seq;
        self.next_seq += 1;
        let msg = Message {
            time_ns,
            seq,
            sender_id,
            recipient_id,
            payload,
        };
        let slot = match self.free.pop() {
            Some(s) => {
                self.slab[s as usize] = Some(msg);
                s
            }
            None => {
                self.slab.push(Some(msg));
                (self.slab.len() - 1) as u32
            }
        };
        self.heap.push(Entry { time_ns, seq, slot });
        Ok(seq)
    }

    /// Delivery instant of the next message, if any.
    pub fn peek_time(&self) -> Option<i64> {
        self.heap.peek().map(|e| e.time_ns)
    }

    /// Pops the next message and advances `current_time_ns` to its time.
    pub fn pop(&mut self) -> Option<Message> {
        let e = self.heap.pop()?;
        self.current_ns = e.time_ns;
        self.free.push(e.slot);
        self.slab[e.slot as usize].take()
    }

    /// Instant of the last popped message (0 before the first pop).
    pub fn current_time_ns(&self) -> i64 {
        self.current_ns
    }

    /// Number of queued messages.
    pub fn len(&self) -> usize {
        self.heap.len()
    }

    /// Whether no message is queued.
    pub fn is_empty(&self) -> bool {
        self.heap.is_empty()
    }

    /// Number of `seq` values handed out so far (== next seq).
    pub fn next_seq(&self) -> i64 {
        self.next_seq
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sched(q: &mut EventQueue, t: i64) -> i64 {
        q.schedule(t, -1, 0, Payload::Start).unwrap()
    }

    #[test]
    fn orders_by_time_then_seq() {
        let mut q = EventQueue::new();
        let seqs: Vec<i64> = [5, 3, 5, 3, 1].iter().map(|&t| sched(&mut q, t)).collect();
        assert_eq!(seqs, vec![0, 1, 2, 3, 4]);
        let got: Vec<(i64, i64)> = std::iter::from_fn(|| q.pop()).map(|m| (m.time_ns, m.seq)).collect();
        assert_eq!(got, vec![(1, 4), (3, 1), (3, 3), (5, 0), (5, 2)]);
        assert_eq!(q.current_time_ns(), 5);
    }

    #[test]
    fn time_travel_and_floor() {
        let mut q = EventQueue::new();
        sched(&mut q, 10);
        assert_eq!(q.current_time_ns(), 0);
        assert!(q.schedule(0, -1, 0, Payload::Start).is_ok());
        q.pop();
        q.pop();
        assert_eq!(q.current_time_ns(), 10);
        assert!(q.schedule(10, -1, 0, Payload::Start).is_ok()); // equal to floor is legal
        let e = q.schedule(9, -1, 0, Payload::Start).unwrap_err();
        assert_eq!((e.requested_ns, e.current_ns), (9, 10));
    }

    /// Interleaved pushes and pops (many equal times) against a reference ordered set.
    #[test]
    fn heap_matches_reference_order() {
        let mut q = EventQueue::new();
        let mut reference = std::collections::BTreeSet::new();
        let mut x: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut rnd = |m: u64| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x % m
        };
        for _ in 0..200_000 {
            if rnd(3) < 2 || reference.is_empty() {
                let t = q.current_time_ns() + rnd(50) as i64;
                let seq = sched(&mut q, t);
                reference.insert((t, seq));
            } else {
                let m = q.pop().unwrap();
                let first = reference.pop_first().unwrap();
                assert_eq!((m.time_ns, m.seq), first);
            }
        }
        while let Some(m) = q.pop() {
            assert_eq!((m.time_ns, m.seq), reference.pop_first().unwrap());
        }
        assert!(reference.is_empty());
    }

    #[test]
    fn seq_never_reused_and_slab_recycled() {
        let mut q = EventQueue::new();
        for i in 0..100 {
            sched(&mut q, i);
            let m = q.pop().unwrap();
            assert_eq!(m.seq, i);
        }
        assert_eq!(q.slab.len(), 1);
        assert_eq!(q.next_seq(), 100);
    }
}
