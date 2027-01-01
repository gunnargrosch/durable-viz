package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

type Order struct {
	Mode string
	IDs  []string
}

// Outer futures combined in an if with an initializer (error handling).
func handler(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "charge", func(sc durable.StepContext) (int, error) { return 1, nil })
	b := durable.StepAsync(ctx, "notify", func(sc durable.StepContext) (int, error) { return 2, nil })
	if _, err := durable.All(ctx, "both", []*durable.Future[int]{a, b}); err != nil {
		_, _ = durable.Step(ctx, "compensate", func(sc durable.StepContext) (int, error) { return 0, nil })
	}
	return nil, nil
}

// Outer futures combined inside an if block.
func conditional(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "reserve", func(sc durable.StepContext) (int, error) { return 1, nil })
	b := durable.StepAsync(ctx, "audit", func(sc durable.StepContext) (int, error) { return 2, nil })
	if order.Mode == "fast" {
		durable.All(ctx, "fast-both", []*durable.Future[int]{a, b})
	}
	_, _ = durable.Step(ctx, "finish", func(sc durable.StepContext) (int, error) { return 0, nil })
	return nil, nil
}

// The inner a shadows the outer a.
func shadowed(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "outer-a", func(sc durable.StepContext) (int, error) { return 1, nil })
	b := durable.StepAsync(ctx, "outer-b", func(sc durable.StepContext) (int, error) { return 2, nil })
	if order.Mode == "shadow" {
		a := durable.StepAsync(ctx, "inner-a", func(sc durable.StepContext) (int, error) { return 3, nil })
		durable.All(ctx, "shadow-all", []*durable.Future[int]{a, b})
	}
	return nil, nil
}

// Started in a loop, combined after it: stays unresolved.
func loopStarted(ctx durable.Context, order Order) (any, error) {
	var c *durable.Future[int]
	for range order.IDs {
		c = durable.StepAsync(ctx, "in-loop", func(sc durable.StepContext) (int, error) { return 1, nil })
	}
	durable.All(ctx, "after-loop", []*durable.Future[int]{c})
	return nil, nil
}

// One outer member and one started in place.
func mixed(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "outer-member", func(sc durable.StepContext) (int, error) { return 1, nil })
	if order.Mode == "mixed" {
		durable.All(ctx, "mixed-all", []*durable.Future[int]{
			a,
			durable.StepAsync(ctx, "inline-member", func(sc durable.StepContext) (int, error) { return 2, nil }),
		})
	}
	return nil, nil
}

// Outer futures combined in a switch case and a nested for.
func switched(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "s1", func(sc durable.StepContext) (int, error) { return 1, nil })
	b := durable.StepAsync(ctx, "s2", func(sc durable.StepContext) (int, error) { return 2, nil })
	switch order.Mode {
	case "all":
		durable.All(ctx, "switch-all", []*durable.Future[int]{a, b})
	}
	return nil, nil
}

func main() {
	durable.Start(handler)
}
