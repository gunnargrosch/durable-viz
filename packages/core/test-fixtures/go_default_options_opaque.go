package main

import (
	"github.com/aws/aws-durable-execution-sdk-go/durable"
)

var options = []durable.HandlerOption{
	durable.WithDefaultStepSemantics(durable.AtMostOnce),
	durable.WithDefaultRetryStrategy(durable.ExponentialBackoff()),
}

var shared = []durable.StepOption{durable.WithSemantics(durable.AtLeastOnce)}

func main() { durable.Start(handler, options...) }

func handler(ctx durable.Context, _ any) (string, error) {
	durable.Step(ctx, "plain", func(durable.StepContext) (int, error) { return 3, nil })
	durable.Step(ctx, "spread-options", func(durable.StepContext) (int, error) { return 3, nil }, shared...)
	return "", nil
}
