package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

func emptyStruct(ctx durable.Context, _ struct{}) (any, error) {
	_, _ = durable.Step(ctx, "a", func(sc durable.StepContext) (int, error) { return 1, nil })
	return nil, nil
}

func mapOfStruct(ctx durable.Context, event map[string]struct{}) (any, error) {
	_, _ = durable.Step(ctx, "b", func(sc durable.StepContext) (int, error) { return 1, nil })
	return nil, nil
}

func emptyInterface(ctx durable.Context, event interface{}) (interface{}, error) {
	_, _ = durable.Step(ctx, "c", func(sc durable.StepContext) (int, error) { return 1, nil })
	return nil, nil
}

func inlineStruct(ctx durable.Context, event struct{ ID string }) (struct{}, error) {
	_, _ = durable.Step(ctx, "d", func(sc durable.StepContext) (int, error) { return 1, nil })
	return struct{}{}, nil
}

func main() {
	durable.Start(emptyStruct)
}
