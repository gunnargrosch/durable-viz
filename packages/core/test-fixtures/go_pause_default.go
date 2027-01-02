package main

import (
	"time"

	"github.com/aws/aws-durable-execution-sdk-go/durable"
)

// The default retry strategy pauses the execution on every second attempt, so every step
// that does not set its own strategy pauses.
var pausing = durable.MustNewRetryStrategy(durable.RetryConfig{
	MaxAttempts: 4,
	PauseEvery:  2,
})

// A strategy that answers with a decision that pauses.
func pauseAfterFirst(attempt durable.RetryAttempt) durable.RetryDecision {
	return durable.RetryDecision{Retry: true, Delay: time.Second, Pause: attempt.Attempt == 1}
}

var options = []durable.HandlerOption{
	durable.WithDefaultRetryStrategy(pausing),
}

func main() { durable.Start(handler, options...) }

func handler(ctx durable.Context, _ any) (string, error) {
	durable.Step(ctx, "inherits", func(durable.StepContext) (int, error) { return 1, nil })
	durable.Step(ctx, "own-no-pause", func(durable.StepContext) (int, error) { return 2, nil },
		durable.WithRetry(durable.NoRetry()))
	durable.Step(ctx, "own-named", func(durable.StepContext) (int, error) { return 3, nil },
		durable.WithRetry(pauseAfterFirst))
	durable.WaitForCallback(ctx, "approval", func(sc durable.StepContext, callbackID string) error { return nil })
	durable.WaitForCallback(ctx, "approval-own", func(sc durable.StepContext, callbackID string) error { return nil },
		durable.WithSubmitterRetry(durable.NoRetry()))
	durable.RunInChildContext(ctx, "child", func(cc durable.Context) (int, error) {
		return durable.Step(cc, "inner", func(durable.StepContext) (int, error) { return 4, nil })
	})
	return "", nil
}
