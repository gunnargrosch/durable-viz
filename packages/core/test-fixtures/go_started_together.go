package main

import (
	"time"

	"github.com/aws/aws-durable-execution-sdk-go/durable"
)

type Order struct {
	Mode string
	IDs  []string
}

func child(c durable.Context) (int, error) {
	return 1, nil
}

// Two child contexts started, then awaited one at a time.
func twoChildren(ctx durable.Context, order Order) (any, error) {
	a := durable.RunInChildContextAsync(ctx, "payment", child)
	b := durable.RunInChildContextAsync(ctx, "inventory", child)
	if _, err := a.Result(ctx); err != nil {
		return nil, err
	}
	if _, err := b.Result(ctx); err != nil {
		return nil, err
	}
	_, _ = durable.Step(ctx, "ship", func(sc durable.StepContext) (int, error) { return 0, nil })
	return nil, nil
}

// A step, a wait, an invoke and a Go branch started together.
func mixedKinds(ctx durable.Context, order Order) (any, error) {
	_, _ = durable.Step(ctx, "validate", func(sc durable.StepContext) (int, error) { return 0, nil })
	s := durable.StepAsync(ctx, "charge", func(sc durable.StepContext) (int, error) { return 1, nil })
	w := durable.WaitAsync(ctx, "cool-down", 30*time.Second)
	i := durable.InvokeAsync[int, Order](ctx, "score", "scorer", order)
	g := durable.Go(ctx, "audit", child)
	_, _ = s.Result(ctx)
	_, _ = w.Result(ctx)
	_, _ = i.Result(ctx)
	_, _ = g.Result(ctx)
	return nil, nil
}

// One started early, then a step before its await: the started operation and the work in between, side by side (DV-68).
func startedAlone(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "slow", func(sc durable.StepContext) (int, error) { return 1, nil })
	_, _ = durable.Step(ctx, "prepare", func(sc durable.StepContext) (int, error) { return 0, nil })
	_, _ = a.Result(ctx)
	return nil, nil
}

// The first await sits between the starts: only the two before it run together.
func awaitBetween(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "one", func(sc durable.StepContext) (int, error) { return 1, nil })
	b := durable.StepAsync(ctx, "two", func(sc durable.StepContext) (int, error) { return 2, nil })
	_, _ = a.Result(ctx)
	c := durable.StepAsync(ctx, "three", func(sc durable.StepContext) (int, error) { return 3, nil })
	_, _ = b.Result(ctx)
	_, _ = c.Result(ctx)
	return nil, nil
}

// Three started; two go to a combinator, which keeps them. The third is awaited after it, so the combinator is work in between: the third and the combinator are one group.
func withCombinator(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "a", func(sc durable.StepContext) (int, error) { return 1, nil })
	b := durable.StepAsync(ctx, "b", func(sc durable.StepContext) (int, error) { return 2, nil })
	c := durable.StepAsync(ctx, "c", func(sc durable.StepContext) (int, error) { return 3, nil })
	if _, err := durable.All(ctx, "ab", []*durable.Future[int]{a, b}); err != nil {
		return nil, err
	}
	_, _ = c.Result(ctx)
	return nil, nil
}

// A durable operation between the starts and the awaits is one more branch of the group.
func inBetween(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "left", func(sc durable.StepContext) (int, error) { return 1, nil })
	b := durable.StepAsync(ctx, "right", func(sc durable.StepContext) (int, error) { return 2, nil })
	_, _ = durable.Step(ctx, "meanwhile", func(sc durable.StepContext) (int, error) { return 0, nil })
	_, _ = a.Result(ctx)
	_, _ = b.Result(ctx)
	return nil, nil
}

// The spans of a and c do not overlap, but both overlap b's, so all three run together (DV-50).
func overlapThroughMember(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "first", func(sc durable.StepContext) (int, error) { return 1, nil })
	b := durable.StepAsync(ctx, "second", func(sc durable.StepContext) (int, error) { return 2, nil })
	_, _ = a.Result(ctx)
	c := durable.StepAsync(ctx, "third", func(sc durable.StepContext) (int, error) { return 3, nil })
	_, _ = b.Result(ctx)
	_, _ = c.Result(ctx)
	_, _ = durable.Step(ctx, "after", func(sc durable.StepContext) (int, error) { return 0, nil })
	return nil, nil
}

// Each one is awaited before the next is started: no two run together.
func oneAtATime(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "first", func(sc durable.StepContext) (int, error) { return 1, nil })
	_, _ = a.Result(ctx)
	b := durable.StepAsync(ctx, "second", func(sc durable.StepContext) (int, error) { return 2, nil })
	_, _ = b.Result(ctx)
	return nil, nil
}

// Two groups, one after the other: the second starts after the first is awaited.
func twoGroups(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "a", func(sc durable.StepContext) (int, error) { return 1, nil })
	b := durable.StepAsync(ctx, "b", func(sc durable.StepContext) (int, error) { return 2, nil })
	_, _ = a.Result(ctx)
	_, _ = b.Result(ctx)
	c := durable.StepAsync(ctx, "c", func(sc durable.StepContext) (int, error) { return 3, nil })
	d := durable.StepAsync(ctx, "d", func(sc durable.StepContext) (int, error) { return 4, nil })
	_, _ = c.Result(ctx)
	_, _ = d.Result(ctx)
	return nil, nil
}

// Work between the starts and the last await: two steps, a wait and a condition with a step in it.
func meanwhile(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "left", func(sc durable.StepContext) (int, error) { return 1, nil })
	_, _ = durable.Step(ctx, "prepare", func(sc durable.StepContext) (int, error) { return 0, nil })
	b := durable.StepAsync(ctx, "right", func(sc durable.StepContext) (int, error) { return 2, nil })
	_ = durable.Wait(ctx, "pause", time.Second)
	if order.Mode == "fast" {
		_, _ = durable.Step(ctx, "rush", func(sc durable.StepContext) (int, error) { return 0, nil })
	}
	_, _ = a.Result(ctx)
	_, _ = durable.Step(ctx, "between-awaits", func(sc durable.StepContext) (int, error) { return 0, nil })
	_, _ = b.Result(ctx)
	_, _ = durable.Step(ctx, "after", func(sc durable.StepContext) (int, error) { return 0, nil })
	return nil, nil
}

// A group inside a child context, and another in an if branch.
func nested(ctx durable.Context, order Order) (any, error) {
	_, _ = durable.RunInChildContext(ctx, "outer", func(c durable.Context) (int, error) {
		x := durable.StepAsync(c, "x", func(sc durable.StepContext) (int, error) { return 1, nil })
		y := durable.StepAsync(c, "y", func(sc durable.StepContext) (int, error) { return 2, nil })
		_, _ = x.Result(c)
		_, _ = y.Result(c)
		return 0, nil
	})
	if order.Mode == "fast" {
		p := durable.StepAsync(ctx, "p", func(sc durable.StepContext) (int, error) { return 1, nil })
		q := durable.StepAsync(ctx, "q", func(sc durable.StepContext) (int, error) { return 2, nil })
		_, _ = p.Result(ctx)
		_, _ = q.Result(ctx)
	}
	return nil, nil
}

// Two started, one awaited only inside an if and one never awaited: stay as they are.
func notAwaitedTogether(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "in-branch", func(sc durable.StepContext) (int, error) { return 1, nil })
	b := durable.StepAsync(ctx, "in-loop", func(sc durable.StepContext) (int, error) { return 2, nil })
	_ = durable.StepAsync(ctx, "forgotten", func(sc durable.StepContext) (int, error) { return 3, nil })
	if order.Mode == "fast" {
		_, _ = a.Result(ctx)
	}
	for range order.IDs {
		_, _ = b.Result(ctx)
	}
	return nil, nil
}

// Started in a loop into a list, awaited later.
func loopStarted(ctx durable.Context, order Order) (any, error) {
	var fs []*durable.Future[int]
	for range order.IDs {
		fs = append(fs, durable.StepAsync(ctx, "each", func(sc durable.StepContext) (int, error) { return 1, nil }))
	}
	for _, f := range fs {
		_, _ = f.Result(ctx)
	}
	return nil, nil
}

// DV-68: a start with nothing between it and its await stays a plain node.
func startThenAwait(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "only", func(sc durable.StepContext) (int, error) { return 1, nil })
	_, _ = a.Result(ctx)
	_, _ = durable.Step(ctx, "after", func(sc durable.StepContext) (int, error) { return 0, nil })
	return nil, nil
}

// DV-68: the work comes after a condition, so it doesn't run with the start.
func workAfterCondition(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "early", func(sc durable.StepContext) (int, error) { return 1, nil })
	if order.Mode == "fast" {
		_, _ = durable.Step(ctx, "in-if", func(sc durable.StepContext) (int, error) { return 0, nil })
	}
	_, _ = durable.Step(ctx, "late", func(sc durable.StepContext) (int, error) { return 0, nil })
	_, _ = a.Result(ctx)
	return nil, nil
}

// DV-68: the work before the condition runs with the start; the condition and what follows it stay in the sequence.
func workBeforeCondition(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "early", func(sc durable.StepContext) (int, error) { return 1, nil })
	_, _ = durable.Step(ctx, "before", func(sc durable.StepContext) (int, error) { return 0, nil })
	if order.Mode == "fast" {
		_, _ = durable.Step(ctx, "in-if", func(sc durable.StepContext) (int, error) { return 0, nil })
	}
	_, _ = a.Result(ctx)
	return nil, nil
}

func main() {
	durable.Start(twoChildren)
}
