package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

func main() {
	durable.Start(handler,
		durable.WithDefaultStepSemantics(durable.AtMostOnce),
		durable.WithDefaultRetryStrategy(durable.MustNewRetryStrategy(durable.RetryConfig{MaxAttempts: 4})),
	)
}

func handler(ctx durable.Context, _ any) (string, error) {
	return durable.Step(ctx, "only", func(durable.StepContext) (string, error) { return "", nil })
}
