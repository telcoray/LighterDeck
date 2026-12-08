package engine

import (
	"testing"
	"time"

	"github.com/telcoray/lighterdeck/engine/internal/feed"
)

// Worked orders stay within IndexBound of the index price, and wait while there is none.

func (r *rig) setStats(s feed.Stats) {
	r.prices.Set(1, s, time.Unix(0, int64(*r.clock*1e9)))
}

func TestChaseHeldNearTheIndex(t *testing.T) {
	r := newRig(t, false)
	r.setStats(feed.Stats{Index: 100, Mark: 100, Bid: 110, Ask: 110.5})
	r.start(t, "chase", 1, 1.0)
	r.step()
	check(t, "buy capped at index + 3%", len(r.api.sent) == 1 && r.api.sent[0].Price == 103, r.api.sent)
	r.setStats(feed.Stats{Index: 100, Mark: 100, Bid: 101, Ask: 101.5})
	r.step()
	check(t, "back under the cap it follows the bid", len(r.api.moves) == 1 && r.api.moves[0] == 101, r.api.moves)

	s := newRig(t, false)
	s.setStats(feed.Stats{Index: 100, Mark: 100, Bid: 89.5, Ask: 90})
	s.start(t, "chase", -1, 1.0)
	s.step()
	check(t, "sell capped at index - 3%", len(s.api.sent) == 1 && s.api.sent[0].Price == 97, s.api.sent)
}

func TestWorkedWaitsWithoutIndex(t *testing.T) {
	r := newRig(t, false)
	r.setStats(feed.Stats{Bid: 100, Ask: 100.5})
	id := r.start(t, "chase", 1, 1.0)
	r.step()
	r.step()
	check(t, "no index, no mark: nothing sent", len(r.api.sent) == 0 && r.alive(id), r.api.sent)
	r.setStats(feed.Stats{Mark: 100, Bid: 100, Ask: 100.5})
	r.step()
	check(t, "the mark stands in for a missing index", len(r.api.sent) == 1 && r.api.sent[0].Price == 100, r.api.sent)
}

func TestIcebergCappedAtIndex(t *testing.T) {
	r := newRig(t, false)
	r.setStats(feed.Stats{Index: 100, Mark: 100, Bid: 100, Ask: 100.5})
	r.start(t, "iceberg", 1, 1.0, "price", 120.0, "slice_pct", 25)
	r.step()
	check(t, "buy slice at index + 3%, not at 120", len(r.api.sent) == 1 && r.api.sent[0].Price == 103, r.api.sent)

	s := newRig(t, false)
	s.setStats(feed.Stats{Index: 100, Mark: 100, Bid: 100, Ask: 100.5})
	s.start(t, "iceberg", -1, 1.0, "price", 105.0, "slice_pct", 25)
	s.step()
	check(t, "a sell resting above the market is untouched", len(s.api.sent) == 1 && s.api.sent[0].Price == 105, s.api.sent)
}

func TestPriceGuard(t *testing.T) {
	r := newRig(t, false)
	r.setStats(feed.Stats{Index: 100, Mark: 100})
	check(t, "inside 10% passes", r.eng.priceGuard(1, 1, 109) == nil && r.eng.priceGuard(1, -1, 91) == nil)
	check(t, "buy past 10% refused", r.eng.priceGuard(1, 1, 111) != nil)
	check(t, "sell past 10% refused", r.eng.priceGuard(1, -1, 89) != nil)
	check(t, "passive side never refused", r.eng.priceGuard(1, 1, 50) == nil && r.eng.priceGuard(1, -1, 200) == nil)
	r.setStats(feed.Stats{})
	check(t, "no index refused", r.eng.priceGuard(1, 1, 100) != nil)
}

// Lighter takes a modify's size as the whole order, the filled part included: a chase moved after a partial fill
// must keep what is left to fill.
func TestChaseModifyKeepsTheFilledPart(t *testing.T) {
	r := newRig(t, false)
	r.start(t, "chase", 1, 1.0)
	r.step()
	o := r.api.book[1]
	o.Remaining, o.Filled = 0.6, 0.4
	r.step() // the engine looks at the order and sees the partial fill
	r.setBidAsk(101, 101.5)
	r.step()
	check(t, "modify sends the whole size", len(r.api.modSizes) == 1 && r.api.modSizes[0] == 1.0, r.api.modSizes)
	check(t, "0.6 still left on the book", r.api.book[1].Remaining == 0.6, r.api.book[1].Remaining)
}
