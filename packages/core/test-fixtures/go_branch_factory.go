package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

// DV-45: parallel branches built by a function, in the shape of the SDK's
// parallel-custom-summary-generator example.
func handler(ctx durable.Context, _ struct{}) (any, error) {
	branch := func(name, fill string) durable.Branch[string] {
		return durable.Branch[string]{Name: name, Func: func(ctx durable.Context) (string, error) {
			return durable.Step(ctx, name, func(durable.StepContext) (string, error) { return fill, nil })
		}}
	}
	_, err := durable.Parallel(ctx, "fan-out", []durable.Branch[string]{
		branch("branch-a", "a"),
		branch("branch-b", "b"),
	})
	return nil, err
}

func main() { durable.Start(handler) }
