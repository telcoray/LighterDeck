package engine

import (
	"math"
	"testing"
)

// Chase in pieces, iceberg top-up and following, what is left under Lighter's minimum at market.

func TestChaseInPieces(t *testing.T) {
	r := newRig(t, false)
	id := r.start(t, "chase", 1, 1.0, "slice_pct", 25)
	r.step()
	first := r.api.sent[0].Size
	check(t, "a piece of about 25% on the bid, post-only", first >= 0.2 && first <= 0.3 && r.api.sent[0].Price == 100 && r.api.sent[0].Post, r.api.sent)
	r.api.end(1, "filled", first)
	r.step()
	r.step()
	check(t, "the next piece when one fills", len(r.api.sent) == 2 && r.alive(id), r.api.sent)
	rule := r.eng.Rule(id)
	check(t, "the fill is counted", math.Abs(rule.State.Filled-first) < 1e-9, rule.State.Filled)
}

func TestChaseRestUnderMinimumAtMarket(t *testing.T) {
	r := newRig(t, false)
	id := r.start(t, "chase", 1, 1.0, "cap", 100.2)
	r.step()
	r.api.end(1, "canceled-post-only", 0.95) // 0.05 left: under the 10 USD minimum at 100
	r.step()
	r.step()
	check(t, "the rest at market, capped, and it ends", len(r.api.sent) == 1 && len(r.api.market_) == 1 &&
		r.api.market_[0] == marketOrder{0.05, 100.2} && !r.alive(id), r.api.sent, r.api.market_)
}

func TestIcebergFollowsTheBid(t *testing.T) {
	r := newRig(t, false)
	r.start(t, "iceberg", 1, 1.0, "price", 101.0, "slice_pct", 25, "post_only", true)
	r.step()
	check(t, "post-only rests on the bid, not across at 101", len(r.api.sent) == 1 && r.api.sent[0].Price == 100, r.api.sent)
	r.setBidAsk(100.5, 101)
	r.step()
	check(t, "moves up with the bid", len(r.api.moves) == 1 && r.api.moves[0] == 100.5, r.api.moves)
	r.setBidAsk(102, 102.5)
	r.step()
	check(t, "never past its own price", r.api.moves[len(r.api.moves)-1] == 101, r.api.moves)
	r.setBidAsk(99, 99.5)
	r.step()
	check(t, "doesn't step back down", r.api.moves[len(r.api.moves)-1] == 101, r.api.moves)
}

func TestIcebergTopsUp(t *testing.T) {
	r := newRig(t, false)
	id := r.start(t, "iceberg", 1, 1.0, "price", 95.0, "slice_pct", 20)
	r.step()
	first := r.api.sent[0].Size
	o := r.api.book[1]
	o.Remaining, o.Filled = math.Round((first-0.15)*1e4)/1e4, 0.15 // most of the slice filled
	r.step()
	check(t, "grows back to a new slice, same order", len(r.api.modSizes) == 1 && len(r.api.sent) == 1, r.api.modSizes, r.api.sent)
	shown := r.api.book[1].Remaining
	check(t, "about 20% on the book again", shown >= 0.16 && shown <= 0.24, shown)
	check(t, "price unchanged", r.api.moves[0] == 95, r.api.moves)
	check(t, "still running", r.alive(id))
}

func TestIcebergRestUnderMinimumAtMarket(t *testing.T) {
	r := newRig(t, false)
	id := r.start(t, "iceberg", -1, 1.0, "price", 99.0, "slice_pct", 25)
	r.step()
	r.api.end(1, "filled", 0.96)
	r.step()
	r.step()
	check(t, "the last 0.04 at market, never under its price", len(r.api.market_) == 1 &&
		r.api.market_[0] == marketOrder{-0.04, 100} && !r.alive(id), r.api.market_)
}
