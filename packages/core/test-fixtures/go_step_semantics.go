package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

func main() {
	durable.Start(handler, durable.WithDefaultStepSemantics(durable.AtLeastOnce))
}

func handler(ctx durable.Context, event any) (any, error) {
	durable.Step(ctx, "most-old", func(sc durable.StepContext) (any, error) { return nil, nil }, durable.WithSemantics(durable.AtMostOncePerRetry))
	durable.Step(ctx, "most-new", func(sc durable.StepContext) (any, error) { return nil, nil }, durable.WithSemantics(durable.AtMostOnce))
	durable.Step(ctx, "async", func(sc durable.StepContext) (any, error) { return nil, nil }, durable.WithSemantics(durable.AtLeastOnceAsync))
	durable.Step(ctx, "least", func(sc durable.StepContext) (any, error) { return nil, nil }, durable.WithSemantics(durable.AtLeastOnce))
	return nil, nil
}
