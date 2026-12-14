package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"math"

	"github.com/telcoray/lighterdeck/engine/internal/i18n"
	"github.com/telcoray/lighterdeck/engine/internal/lighter"
)

// ---------- orders worked on the book: chase and iceberg ----------
// One limit order at a time. When it leaves the book Lighter says how it ended, and only that decides what comes
// next: never another order on a guess, so the total can't be sent twice. Cancelling the order by hand ends the
// rule. With Auto off they wait, and the order on the book stays where it is. Prices stay within IndexBound of
// the index (indexCap), and they wait while there is no index price.

// StartWorking adds a chase, an iceberg or a TWAP; fields are the rest of the rule (cap, until, price, slice_pct;
// a TWAP's minutes and style).
func (e *Engine) StartWorking(kind string, mid, side int, qty float64, fields map[string]json.RawMessage) (*Rule, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.armed && kind == "twap" {
		return nil, &ValueError{i18n.L("Il TWAP con stile lavora con Auto: attivalo prima di inviarlo", "A styled TWAP works through Auto: turn it on first")}
	}
	if !e.armed {
		return nil, &ValueError{i18n.L("Chase e Iceberg lavorano con Auto: attivalo prima di inviarli", "Chase and Iceberg work through Auto: turn it on first")}
	}
	add := map[string]json.RawMessage{}
	for k, v := range fields {
		add[k] = v
	}
	add["type"], add["market_id"], add["side"], add["qty"] = raw(kind), raw(mid), raw(side), raw(qty)
	if kind == "twap" {
		if err := e.twapFields(add); err != nil {
			return nil, err
		}
	}
	r, err := e.addRule(add)
	if err != nil {
		return nil, err
	}
	r.State.Filled = 0
	e.save()
	return r.clone(), nil
}

// Working is, for the site, the order on the book of each worked rule by its client order index.
type Working struct {
	Kind   string  `json:"kind"`
	Qty    float64 `json:"qty"`
	Filled float64 `json:"filled"`
	Rule   string  `json:"rule"`
}

func (e *Engine) work(ctx context.Context) {
	if !e.armed || !e.api.HasSigner() {
		return
	}
	changed := false
	for _, r := range e.list() {
		if !workingKinds[r.Type] || !r.Enabled {
			continue
		}
		var ch bool
		var err error
		switch r.Type {
		case "chase":
			ch, err = e.chase(ctx, r)
		case "twap":
			ch, err = e.twap(ctx, r)
		default:
			ch, err = e.iceberg(ctx, r)
		}
		if err == nil {
			if r.State.Errors != 0 {
				r.State.Errors = 0
				ch = true
			}
			changed = changed || ch
			continue
		}
		r.State.Errors++
		changed = true
		if r.State.Errors == 1 {
			e.note(fmt.Sprintf("%s: %v", e.describe(r), err), "error", r)
		}
		if r.State.Errors >= 5 {
			e.endWorking(r, fmt.Sprintf("stopped after repeated errors: %v", err), "error")
		}
	}
	if changed {
		e.save()
	}
}

func (e *Engine) endWorking(r *Rule, why, level string) {
	e.note(e.describe(r)+": "+why, level, nil)
	e.remove(r.ID)
}

func (e *Engine) left(r *Rule) float64 {
	m := e.api.Market(r.MarketID)
	if m == nil {
		return r.Qty - r.State.Filled
	}
	return m.RoundSize(r.Qty - r.State.Filled)
}

func (e *Engine) sendWorking(ctx context.Context, r *Rule, qty, price float64, postOnly bool) error {
	if err := e.priceGuard(r.MarketID, r.Side, price); err != nil {
		return err
	}
	st, coi := &r.State, e.api.NewCOI()
	// kept before sending: if the answer is lost, the order is looked for instead of sent again
	st.Coi, st.OrderIndex, st.Price, st.Remaining, st.Done, st.Checked, st.Missing = coi, nil, price, qty, 0, e.now(), 0
	e.save()
	mid, size, reduce := r.MarketID, float64(r.Side)*qty, r.ReduceOnly
	return e.io(func() error {
		_, err := e.api.LimitOrder(ctx, mid, size, price, reduce, postOnly, coi)
		return err
	})
}

// readWorking: the order on the book, or how it ended; neither while Lighter hasn't listed it.
func (e *Engine) readWorking(ctx context.Context, r *Rule) (*lighter.Order, *lighter.Outcome, error) {
	st, mid := &r.State, r.MarketID
	st.Checked = e.now()
	coi := st.Coi
	var orders []lighter.Order
	if err := e.io(func() (err error) { orders, err = e.api.ActiveOrders(ctx, mid); return }); err != nil {
		return nil, nil, err
	}
	for i := range orders {
		if o := orders[i]; o.ClientOrderIndex == coi {
			st.OrderIndex, st.Remaining, st.Done, st.Price, st.Missing = i64(o.OrderIndex), o.Remaining, o.Filled, o.Price, 0
			return &o, nil, nil
		}
	}
	var out *lighter.Outcome
	if err := e.io(func() (err error) { out, err = e.api.OrderOutcome(ctx, mid, coi); return }); err != nil {
		return nil, nil, err
	}
	if out != nil {
		filled := st.Filled + out.Filled
		if m := e.api.Market(mid); m != nil {
			filled = m.RoundSize(filled)
		}
		st.Filled, st.Coi, st.OrderIndex, st.Done, st.Missing = filled, 0, nil, 0, 0
		return nil, out, nil
	}
	st.Missing++
	if st.Missing >= MissingLimit {
		e.endWorking(r, "its order isn't on Lighter's lists, stopped: check the open orders", "error")
	}
	return nil, nil, nil
}

// least is Lighter's smallest order at this price.
func (e *Engine) least(mid int, price float64) float64 {
	m := e.api.Market(mid)
	return math.Max(m.MinBase, m.MinQuote/price)
}

// slice is the next piece of a worked order: about SlicePct of the size, ±20% so the book doesn't show the same
// size over and over, never under Lighter's minimum, and all of what is left when the rest would fall under it.
func (e *Engine) slice(r *Rule, left, price float64) float64 {
	m, least := e.api.Market(r.MarketID), e.least(r.MarketID, price)
	qty := m.RoundSize(r.Qty * r.SlicePct / 100 * (0.8 + 0.4*e.random()))
	qty = math.Max(qty, m.RoundSize(least+math.Pow10(-m.SizeDecimals)))
	if left-qty < least {
		qty = left
	}
	return math.Min(qty, left)
}

// finishAtMarket: what is left is under Lighter's minimum for a limit, so it goes at market, never past limit
// (the rule's price or cap, 0 for none) nor IndexBound from the index; then the rule ends.
func (e *Engine) finishAtMarket(ctx context.Context, r *Rule, left, limit float64) (bool, error) {
	mid, side := r.MarketID, r.Side
	ref := e.best(mid, -side) // a buy takes the ask
	if limit != 0 {
		if side > 0 {
			ref = math.Min(ref, limit)
		} else {
			ref = math.Max(ref, limit)
		}
	}
	ref, ok := e.indexCap(mid, side, ref)
	if !ok || ref <= 0 {
		return false, nil // waits for a price
	}
	size, reduce := float64(side)*left, r.ReduceOnly
	if err := e.io(func() error { _, err := e.api.MarketOrder(ctx, mid, size, ref, reduce); return err }); err != nil {
		e.endWorking(r, fmt.Sprintf("%s left, under Lighter's minimum for a limit, not sent at market: %v", G(left), err), "warning")
		return true, nil
	}
	e.endWorking(r, fmt.Sprintf("%s left, under Lighter's minimum for a limit: sent at market", G(left)), "warning")
	return true, nil
}

// chaseTimeUp: a chase's time is up with no order on the book: what is left goes at market or is let go.
func (e *Engine) chaseTimeUp(ctx context.Context, r *Rule, left, best float64) (bool, error) {
	mid, side := r.MarketID, r.Side
	if !r.ThenMarket || left <= 0 {
		e.endWorking(r, fmt.Sprintf("time up: %s not filled", G(left)), "warning")
		return true, nil
	}
	s, _ := e.prices.Stats(mid)
	ref := s.Bid
	if side > 0 {
		ref = s.Ask
	}
	if ref == 0 {
		ref = best
	}
	ref, ok := e.indexCap(mid, side, ref)
	if !ok {
		e.endWorking(r, fmt.Sprintf("time up: %s not sent at market, no index price", G(left)), "warning")
		return true, nil
	}
	size, reduce := float64(side)*left, r.ReduceOnly
	if err := e.io(func() error { _, err := e.api.MarketOrder(ctx, mid, size, ref, reduce); return err }); err != nil {
		return true, err
	}
	e.endWorking(r, fmt.Sprintf("time up: %s sent at market", G(left)), "warning")
	return true, nil
}

// A chase keeps one maker order on the own side's best price. With SlicePct it shows only a piece of the size at a
// time, the next when one fills; what is left under Lighter's minimum for a limit goes at market.
func (e *Engine) chase(ctx context.Context, r *Rule) (bool, error) {
	st, mid, side := &r.State, r.MarketID, r.Side
	now := e.now()
	best := e.best(mid, side)
	if best == 0 || (!e.bookFresh(mid) && now-float64(e.prices.UpdatedAt().UnixNano())/1e9 > 15) {
		return false, nil
	}
	target := best
	if r.Cap != 0 {
		if side > 0 {
			target = math.Min(best, r.Cap)
		} else {
			target = math.Max(best, r.Cap)
		}
	}
	target, ok := e.indexCap(mid, side, target)
	if !ok {
		return false, nil
	}
	target = e.roundPrice(mid, target)
	expired := r.Until != 0 && now >= r.Until
	if st.Coi == 0 {
		left := e.left(r)
		if left <= 0 {
			e.endWorking(r, "filled", "warning")
			return true, nil
		}
		if expired {
			return e.chaseTimeUp(ctx, r, left, best)
		}
		if left < e.least(mid, target) {
			return e.finishAtMarket(ctx, r, left, r.Cap)
		}
		qty := left
		if r.SlicePct > 0 {
			qty = e.slice(r, left, target)
		}
		if err := e.sendWorking(ctx, r, qty, target, true); err != nil {
			return true, err
		}
		st.Slices++
		if r.SlicePct > 0 {
			e.note(fmt.Sprintf("%s: piece %d, %s at %s", e.describe(r), st.Slices, G(qty), G(target)), "info", r)
		} else if st.Slices == 1 {
			e.note(fmt.Sprintf("%s: at %s", e.describe(r), G(target)), "info", r)
		}
		return true, nil
	}
	if st.OrderIndex == nil || expired || now-st.Checked >= WorkingCheck {
		act, out, err := e.readWorking(ctx, r)
		if err != nil {
			return true, err
		}
		if out != nil {
			left := e.left(r)
			switch {
			case left <= 0:
				e.endWorking(r, "filled", "warning")
			case st.Expiring:
				return e.chaseTimeUp(ctx, r, left, best)
			case out.Status != "filled" && out.Status != "canceled-post-only":
				// filled: the next piece goes; canceled-post-only: the price moved under it, it goes again
				e.endWorking(r, fmt.Sprintf("order %s, %s not filled", out.Status, G(left)), "warning")
			}
			return true, nil
		}
		if act == nil {
			return !e.has(r.ID), nil
		}
	}
	if expired && !st.Expiring {
		st.Expiring, st.Checked = true, 0
		oi := *st.OrderIndex
		return true, e.io(func() error { return e.api.CancelOrder(ctx, mid, oi) })
	}
	if !st.Expiring && target != st.Price && now >= e.rateUntil && now-st.Moved >= e.trailEvery() {
		if err := e.priceGuard(mid, side, target); err != nil {
			return true, err
		}
		st.Moved = now
		oi, size := *st.OrderIndex, st.Done+st.Remaining // the whole order: Lighter keeps what already filled
		if err := e.io(func() error { return e.api.ModifyOrder(ctx, mid, oi, size, target) }); err != nil {
			if rateLimited(err) {
				first := e.now() >= e.rateUntil
				e.rateUntil = e.now() + RateLimitPause
				if first {
					e.note(fmt.Sprintf("%s: Lighter's limit on transactions reached; pausing modifies for %.0f s", e.describe(r), RateLimitPause), "warning", r)
				}
				return true, nil
			}
			return true, err
		}
		st.Price = target
		return true, nil
	}
	return false, nil
}

// icebergPrice: the rule's price; post-only, the own side's best price when that is short of it, so it rests at
// the top of the book instead of being refused for crossing. Never past IndexBound from the index.
func (e *Engine) icebergPrice(r *Rule) (float64, bool) {
	mid, side := r.MarketID, r.Side
	p := r.Price
	if r.PostOnly {
		best := e.best(mid, side)
		if best <= 0 {
			return 0, false
		}
		if side > 0 {
			p = math.Min(p, best)
		} else {
			p = math.Max(p, best)
		}
	}
	p, ok := e.indexCap(mid, side, p)
	if !ok {
		return 0, false
	}
	return e.roundPrice(mid, p), true
}

// An iceberg shows a slice of the size at a time. Once more than half of the slice on the book has filled it
// grows back to a new slice, and post-only it moves up (a sell down) with the best price, never past its own.
func (e *Engine) iceberg(ctx context.Context, r *Rule) (bool, error) {
	st, mid, side := &r.State, r.MarketID, r.Side
	m := e.api.Market(mid)
	now := e.now()
	if st.Coi == 0 {
		left := e.left(r)
		if left <= 0 {
			e.endWorking(r, "filled", "warning")
			return true, nil
		}
		if now < st.Retry {
			return false, nil
		}
		price, ok := e.icebergPrice(r)
		if !ok {
			return false, nil
		}
		if left < e.least(mid, price) {
			return e.finishAtMarket(ctx, r, left, r.Price)
		}
		qty := e.slice(r, left, price)
		if err := e.sendWorking(ctx, r, qty, price, r.PostOnly); err != nil {
			return true, err
		}
		st.Slices++
		e.note(fmt.Sprintf("%s: slice %d, %s", e.describe(r), st.Slices, G(qty)), "info", r)
		return true, nil
	}
	changed := false
	if st.OrderIndex == nil || now-st.Checked >= WorkingCheck {
		act, out, err := e.readWorking(ctx, r)
		if err != nil {
			return true, err
		}
		if out != nil {
			switch {
			case out.Status == "canceled-post-only":
				st.Retry = now + 5 // it would have crossed: it tries again when the price has moved
			case out.Status != "filled":
				e.endWorking(r, fmt.Sprintf("order %s, %s not sent", out.Status, G(e.left(r))), "warning")
			case e.left(r) <= 0:
				e.endWorking(r, "filled", "warning")
			}
			return true, nil
		}
		if act == nil {
			return !e.has(r.ID), nil
		}
		changed = true
	}
	if st.OrderIndex == nil || now-st.Moved < FastModifyEvery {
		return changed, nil
	}
	price, ok := e.icebergPrice(r)
	if !ok {
		return changed, nil
	}
	if (side > 0 && price < st.Price) || (side < 0 && price > st.Price) {
		price = st.Price // it only moves towards its own price
	}
	total := m.RoundSize(st.Done + st.Remaining)
	size := total
	more := m.RoundSize(e.left(r) - total) // what isn't on the book yet
	if more > 0 && st.Remaining <= r.Qty*r.SlicePct/100/2 {
		size = m.RoundSize(st.Done + e.slice(r, m.RoundSize(e.left(r)-st.Done), price))
	}
	if size == total && price == st.Price {
		return changed, nil
	}
	if err := e.priceGuard(mid, side, price); err != nil {
		return true, err
	}
	st.Moved = now
	oi := *st.OrderIndex
	if err := e.io(func() error { return e.api.ModifyOrder(ctx, mid, oi, size, price) }); err != nil {
		st.Checked = 0 // it may have filled meanwhile: look before trying again
		return true, err
	}
	if size > total {
		st.Slices++
		e.note(fmt.Sprintf("%s: topped up to %s on the book", e.describe(r), G(m.RoundSize(size-st.Done))), "info", r)
	}
	st.Price, st.Remaining = price, m.RoundSize(size-st.Done)
	return true, nil
}

// WorkingOrders: the order on the book of each worked rule, by its client order index.
func (e *Engine) WorkingOrders() map[string]Working {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := map[string]Working{}
	for _, r := range e.rules {
		if workingKinds[r.Type] && r.State.Coi != 0 {
			out[fmt.Sprint(r.State.Coi)] = Working{Kind: r.Type, Qty: r.Qty, Filled: r.State.Filled, Rule: r.ID}
		}
	}
	return out
}
