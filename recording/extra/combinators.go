// Recording-only handler: Join and Select, and All with a member that fails, which
// none of the examples have. Not part of ../examples.
package main

import (
	"github.com/aws/aws-durable-execution-sdk-go/durable"
)

type Input struct{}

type Payload struct {
	Fail bool `json:"fail"`
}

func handler(ctx durable.Context, _ Input) (any, error) {
	// Join waits for a step and a child context started earlier.
	charge := durable.StepAsync(ctx, "charge-card", func(sc durable.StepContext) (string, error) {
		return "charged", nil
	})
	reserve := durable.Go(ctx, "reserve-stock", func(c durable.Context) (int, error) {
		return durable.Step(c, "reserve-items", func(sc durable.StepContext) (int, error) { return 3, nil })
	})
	if err := durable.Join(ctx, "settle-order", []durable.Awaitable{charge, reserve}); err != nil {
		return nil, err
	}

	// Select runs named branches and takes the first to finish.
	winner, _, err := durable.Select(ctx, "shipping-quote", []durable.Branch[string]{
		{Name: "primary", Func: func(c durable.Context) (string, error) {
			return durable.Step(c, "primary-quote", func(sc durable.StepContext) (string, error) { return "12.50", nil })
		}},
		{Name: "fallback", Func: func(c durable.Context) (string, error) {
			return durable.Step(c, "fallback-quote", func(sc durable.StepContext) (string, error) { return "14.00", nil })
		}},
	})
	if err != nil {
		return nil, err
	}

	// All fails fast when a member fails. The handler carries on.
	inventory := durable.InvokeAsync[map[string]any](ctx, "check-inventory", "InventoryFunction", Payload{})
	payment := durable.InvokeAsync[map[string]any](ctx, "charge-payment", "PaymentFunction", Payload{Fail: true})
	_, allErr := durable.All(ctx, "prepare-both", []*durable.Future[map[string]any]{inventory, payment})

	return durable.Step(ctx, "record-outcome", func(sc durable.StepContext) (map[string]any, error) {
		return map[string]any{"winner": winner, "allFailed": allErr != nil}, nil
	})
}

func main() {
	durable.Start(handler)
}
