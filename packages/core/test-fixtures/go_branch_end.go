package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

type Order struct {
	Bulk  bool
	Flag  bool
	Other bool
	Items []string
}

// A then-branch that ends with a loop, then returns: the run ends when the loop is done.
func loopThenReturn(ctx durable.Context, order Order) (string, error) {
	if order.Bulk {
		for _, item := range order.Items {
			durable.Step(ctx, "item", func(sc durable.StepContext) (string, error) { return item, nil })
		}
		return "bulk", nil
	}
	return durable.Step(ctx, "single", func(sc durable.StepContext) (string, error) { return "one", nil })
}

// A then-branch that ends with an if that has durable work, then returns: the "no" side ends the run too.
func ifThenReturn(ctx durable.Context, order Order) (string, error) {
	if order.Other {
		if order.Flag {
			durable.Step(ctx, "flagged", func(sc durable.StepContext) (string, error) { return "f", nil })
		}
		return "other", nil
	}
	return durable.Step(ctx, "single", func(sc durable.StepContext) (string, error) { return "one", nil })
}

// An else that ends with an if that has durable work, then returns.
func elseEndsWithIf(ctx durable.Context, order Order) (string, error) {
	if order.Bulk {
		durable.Step(ctx, "bulk", func(sc durable.StepContext) (string, error) { return "b", nil })
	} else {
		if order.Flag {
			durable.Step(ctx, "flagged", func(sc durable.StepContext) (string, error) { return "f", nil })
		}
		return "else", nil
	}
	return durable.Step(ctx, "tail", func(sc durable.StepContext) (string, error) { return "t", nil })
}

// A branch in a loop that ends with an inner loop, then continues.
func loopThenContinue(ctx durable.Context, order Order) (string, error) {
	for _, item := range order.Items {
		if order.Bulk {
			for _, part := range order.Items {
				durable.Step(ctx, "part", func(sc durable.StepContext) (string, error) { return part, nil })
			}
			continue
		}
		durable.Step(ctx, "single", func(sc durable.StepContext) (string, error) { return item, nil })
	}
	return "", nil
}

func main() { durable.Start(loopThenReturn) }
