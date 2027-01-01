package main

import (
	"time"

	"github.com/aws/aws-durable-execution-sdk-go/durable"
)

var options = []durable.HandlerOption{
	durable.WithDefaultStepSemantics(durable.AtLeastOnceAsync),
	durable.WithDefaultRetryStrategy(durable.ExponentialBackoff()),
}

func main() { durable.Start(handler, options...) }

func handler(ctx durable.Context, _ any) (string, error) {
	durable.Step(ctx, "plain", func(durable.StepContext) (int, error) { return 3, nil })
	durable.Step(ctx, "pinned", func(durable.StepContext) (int, error) { return 3, nil },
		durable.WithSemantics(durable.AtLeastOnce))
	durable.Step(ctx, "own-retry", func(durable.StepContext) (int, error) { return 3, nil },
		durable.WithRetry(durable.NoRetry()))
	durable.RunInChildContext(ctx, "child", func(cc durable.Context) (int, error) {
		return durable.Step(cc, "inner", func(durable.StepContext) (int, error) { return 1, nil })
	})
	durable.Wait(ctx, "pause", time.Second)
	return "", nil
}
