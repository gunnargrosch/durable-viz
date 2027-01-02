package main

import (
	"errors"

	"github.com/aws/aws-durable-execution-sdk-go/durable"
)

type Order struct {
	A, B, C, D bool
	Lookup     map[string]string
	ID         string
}

func validate(id string, strict bool) error { return errors.New("bad") }

// An initializer before the condition: the condition is what follows the semicolon.
func initializer(ctx durable.Context, order Order) (string, error) {
	if code, ok := order.Lookup[order.ID]; ok {
		durable.Step(ctx, "known", func(sc durable.StepContext) (string, error) { return code, nil })
	}
	return "", nil
}

// A condition written over two lines, with and without durable work in the branch.
func multiLine(ctx durable.Context, order Order) (string, error) {
	if order.A &&
		order.B {
		durable.Step(ctx, "both", func(sc durable.StepContext) (string, error) { return "b", nil })
	}
	if order.C ||
		order.D {
		return "skipped", nil
	}
	return durable.Step(ctx, "finish", func(sc durable.StepContext) (string, error) { return "f", nil })
}

// Error handling in a multi-line header, and after a durable call, is not a decision.
func errorHandling(ctx durable.Context, order Order) (string, error) {
	first, err := durable.Step(ctx, "first", func(sc durable.StepContext) (string, error) { return "1", nil })
	if err != nil {
		return "", err
	}
	if err := validate(
		first,
		true,
	); err != nil {
		return "", err
	}
	if _, err := durable.Step(ctx, "second", func(sc durable.StepContext) (string, error) { return "2", nil }); err != nil {
		return "", err
	}
	return durable.Step(ctx, "third", func(sc durable.StepContext) (string, error) { return "3", nil })
}

func main() { durable.Start(initializer) }
