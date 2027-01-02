package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

type Order struct {
	A, B, C bool
}

// must returns the value of a durable call that returned it with an error.
func must[T any](value T, err error) T {
	return value
}

// The operation on the right of a chain of && and ||: each one gets the condition of its own operand.
func mixed(ctx durable.Context, order Order) (string, error) {
	x := order.A && order.B || must(durable.Step(ctx, "or-after-and", func(sc durable.StepContext) (bool, error) { return true, nil }))
	y := order.A || order.B && must(durable.Step(ctx, "and-after-or", func(sc durable.StepContext) (bool, error) { return true, nil }))
	z := order.A && (order.B || must(durable.Step(ctx, "in-group", func(sc durable.StepContext) (bool, error) { return true, nil })))
	w := (order.A || order.B) && must(durable.Step(ctx, "after-group", func(sc durable.StepContext) (bool, error) { return true, nil }))
	if x || y || z || w {
		return "", nil
	}
	return "", nil
}

// A comma starts a new operand list, and a group that closed before the call adds nothing.
func arguments(ctx durable.Context, order Order) (string, error) {
	ok := check(order.A && order.B, must(durable.Step(ctx, "second-argument", func(sc durable.StepContext) (bool, error) { return true, nil })))
	if ok && (order.A || order.B) && must(durable.Step(ctx, "guarded", func(sc durable.StepContext) (bool, error) { return true, nil })) {
		return "", nil
	}
	return "", nil
}

func check(a bool, b bool) bool { return a && b }

// The condition of an `if` names a durable operation by its name.
func ifLabel(ctx durable.Context, order Order) (string, error) {
	if order.A && must(durable.Step(ctx, "fetch", func(sc durable.StepContext) (bool, error) { return true, nil })) {
		durable.Step(ctx, "act", func(sc durable.StepContext) (string, error) { return "a", nil })
	} else if order.B {
		durable.Step(ctx, "fallback", func(sc durable.StepContext) (string, error) { return "f", nil })
	}
	return "", nil
}

func main() { durable.Start(mixed) }
