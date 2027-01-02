package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

type Order struct{ Skip bool }

// DV-3: a guard between two starts, so the start after it may not run.
func handler(ctx durable.Context, order Order) (any, error) {
	a := durable.StepAsync(ctx, "audit", func(sc durable.StepContext) (int, error) { return 0, nil })
	if order.Skip {
		return nil, nil
	}
	b := durable.StepAsync(ctx, "charge", func(sc durable.StepContext) (int, error) { return 1, nil })
	c := durable.StepAsync(ctx, "reserve", func(sc durable.StepContext) (int, error) { return 2, nil })
	_, _ = a.Result(ctx)
	_, _ = b.Result(ctx)
	_, _ = c.Result(ctx)
	return nil, nil
}

func main() { durable.Start(handler) }
