package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

type Order struct {
	Express bool
}

// Durable calls in the conditions of an if and an else if, with durable bodies in the chain.
func chain(ctx durable.Context, order Order) (string, error) {
	if durable.Step(ctx, "check-stock", func(sc durable.StepContext) (bool, error) { return true, nil }) {
		durable.Step(ctx, "ship", func(sc durable.StepContext) (string, error) { return "s", nil })
	} else if durable.Step(ctx, "check-supplier", func(sc durable.StepContext) (bool, error) { return true, nil }) {
		durable.Step(ctx, "backorder", func(sc durable.StepContext) (string, error) { return "b", nil })
	} else {
		durable.Step(ctx, "refund", func(sc durable.StepContext) (string, error) { return "r", nil })
	}
	return durable.Step(ctx, "done", func(sc durable.StepContext) (string, error) { return "d", nil })
}

// A call in an else if condition whose body has no durable work.
func noBody(ctx durable.Context, order Order) (string, error) {
	if order.Express {
		durable.Step(ctx, "express", func(sc durable.StepContext) (string, error) { return "e", nil })
	} else if durable.Step(ctx, "check-slot", func(sc durable.StepContext) (bool, error) { return true, nil }) {
		order.Express = false
	}
	return durable.Step(ctx, "finish", func(sc durable.StepContext) (string, error) { return "f", nil })
}

// An else if whose body returns: the call runs only when the first condition failed.
func returning(ctx durable.Context, order Order) (string, error) {
	if order.Express {
		return durable.Step(ctx, "rush", func(sc durable.StepContext) (string, error) { return "r", nil })
	} else if durable.Step(ctx, "check-credit", func(sc durable.StepContext) (bool, error) { return true, nil }) {
		return "credit", nil
	}
	return durable.Step(ctx, "standard", func(sc durable.StepContext) (string, error) { return "s", nil })
}

func main() { durable.Start(chain) }
