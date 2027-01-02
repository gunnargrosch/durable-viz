package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

type Order struct {
	Enabled bool
	Paid    bool
}

// must returns the value of a durable call that returned it with an error.
func must[T any](value T, err error) T {
	return value
}

// An operation on the right of && runs only when the left side is true, and one on the right of ||
// only when it is false.
func andOr(ctx durable.Context, order Order) (string, error) {
	if order.Enabled && must(durable.Step(ctx, "check", func(sc durable.StepContext) (bool, error) { return true, nil })) {
		durable.Step(ctx, "act", func(sc durable.StepContext) (string, error) { return "a", nil })
	}
	paid := order.Paid || must(durable.Step(ctx, "lookup", func(sc durable.StepContext) (bool, error) { return true, nil }))
	if paid {
		durable.Step(ctx, "ship", func(sc durable.StepContext) (string, error) { return "s", nil })
	}
	return "", nil
}

// A helper that makes durable calls, on the right of &&.
func verify(ctx durable.Context) bool {
	ok, _ := durable.Step(ctx, "verify", func(sc durable.StepContext) (bool, error) { return true, nil })
	return ok
}

func helperOperand(ctx durable.Context, order Order) (string, error) {
	if order.Enabled && verify(ctx) {
		return "", nil
	}
	return durable.Step(ctx, "fallback", func(sc durable.StepContext) (string, error) { return "f", nil })
}

// An operation on the left runs always.
func leftOperand(ctx durable.Context, order Order) (string, error) {
	if must(durable.Step(ctx, "first", func(sc durable.StepContext) (bool, error) { return true, nil })) && order.Paid {
		durable.Step(ctx, "act", func(sc durable.StepContext) (string, error) { return "a", nil })
	}
	return "", nil
}

func main() { durable.Start(andOr) }
