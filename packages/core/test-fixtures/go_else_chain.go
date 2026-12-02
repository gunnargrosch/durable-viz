package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

type RouteEvent struct {
	Vip      bool
	Amount   int
	Region   string
	Priority bool
}

type RouteResult struct {
	Status string
}

func routeHandler(ctx durable.Context, event RouteEvent) (RouteResult, error) {
	if _, err := durable.Step(ctx, "open-case", func(sc durable.StepContext) (bool, error) {
		return true, nil
	}); err != nil {
		return RouteResult{}, err
	}

	_, chargeErr := durable.Step(ctx, "charge", func(sc durable.StepContext) (bool, error) {
		return true, nil
	})
	if chargeErr != nil {
		if _, refundErr := durable.Step(ctx, "refund", func(sc durable.StepContext) (bool, error) {
			return true, nil
		}); refundErr != nil {
			return RouteResult{}, refundErr
		}
		return RouteResult{Status: "failed"}, nil
	} else {
		durable.Step(ctx, "receipt", func(sc durable.StepContext) (bool, error) { return true, nil })
	}

	// Pick a tier: one branch runs, then the flow continues at "finish".
	if event.Vip {
		durable.Step(ctx, "vip-perk", func(sc durable.StepContext) (bool, error) { return true, nil })
	} else if event.Amount > 100 {
		durable.Step(ctx, "discount", func(sc durable.StepContext) (bool, error) { return true, nil })
	} else {
		durable.Step(ctx, "standard", func(sc durable.StepContext) (bool, error) { return true, nil })
	}

	// The if body has no durable calls, only the else does.
	if event.Region == "eu" {
		_ = event.Region
	} else {
		durable.Step(ctx, "export-check", func(sc durable.StepContext) (bool, error) { return true, nil })
	}

	// A nested chain at the end of an outer branch rejoins after the outer chain.
	if event.Priority {
		if event.Amount > 500 {
			durable.Step(ctx, "escalate", func(sc durable.StepContext) (bool, error) { return true, nil })
		} else {
			durable.Step(ctx, "fast-lane", func(sc durable.StepContext) (bool, error) { return true, nil })
		}
	} else {
		durable.Step(ctx, "queue", func(sc durable.StepContext) (bool, error) { return true, nil })
	}

	durable.Step(ctx, "finish", func(sc durable.StepContext) (bool, error) { return true, nil })
	return RouteResult{
		Status: "ok",
	}, nil
}

func main() {
	durable.Start(routeHandler)
}
