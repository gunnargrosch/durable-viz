package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

type Batch struct {
	Groups []Group
}

type Group struct {
	Parts []Part
}

type Part struct {
	Skip bool
	Stop bool
	Bulk bool
}

// Guards that continue and break the outer loop from the inner one.
func guards(ctx durable.Context, batch Batch) (string, error) {
Outer:
	for _, group := range batch.Groups {
		for _, part := range group.Parts {
			if part.Skip {
				continue Outer
			}
			if part.Stop {
				break Outer
			}
			durable.Step(ctx, "part", func(sc durable.StepContext) (string, error) { return "p", nil })
		}
		durable.Step(ctx, "group-tail", func(sc durable.StepContext) (string, error) { return "g", nil })
	}
	return durable.Step(ctx, "finish", func(sc durable.StepContext) (string, error) { return "f", nil })
}

// A branch with durable work that ends with continue Outer, and one that ends with a plain continue.
func branches(ctx durable.Context, batch Batch) (string, error) {
Outer:
	for _, group := range batch.Groups {
		for _, part := range group.Parts {
			if part.Bulk {
				durable.Step(ctx, "bulk", func(sc durable.StepContext) (string, error) { return "b", nil })
				continue Outer
			}
			if part.Skip {
				durable.Step(ctx, "skipped", func(sc durable.StepContext) (string, error) { return "s", nil })
				continue
			}
			durable.Step(ctx, "part", func(sc durable.StepContext) (string, error) { return "p", nil })
		}
	}
	return "", nil
}

// A label that names the innermost loop is an ordinary continue.
func innermost(ctx durable.Context, batch Batch) (string, error) {
	for _, group := range batch.Groups {
	Inner:
		for _, part := range group.Parts {
			if part.Skip {
				continue Inner
			}
			durable.Step(ctx, "part", func(sc durable.StepContext) (string, error) { return "p", nil })
		}
		durable.Step(ctx, "group-tail", func(sc durable.StepContext) (string, error) { return "g", nil })
	}
	return "", nil
}

func main() { durable.Start(guards) }
