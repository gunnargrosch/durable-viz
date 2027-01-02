package main

import (
	"time"

	"github.com/aws/aws-durable-execution-sdk-go/durable"
)

// A retry strategy kept in a variable, which pauses, and one that does not.
var pausing = durable.MustNewRetryStrategy(durable.RetryConfig{MaxAttempts: 4, PauseEvery: 3})
var steady = durable.MustNewRetryStrategy(durable.RetryConfig{MaxAttempts: 4, PauseEvery: 0})

func handler(ctx durable.Context, _ any) (string, error) {
	durable.Step(ctx, "pauses", func(durable.StepContext) (int, error) { return 1, nil },
		durable.WithRetry(pausing))
	durable.Step(ctx, "steady", func(durable.StepContext) (int, error) { return 2, nil },
		durable.WithRetry(steady))
	durable.Step(ctx, "inline-decision", func(durable.StepContext) (int, error) { return 3, nil },
		durable.WithRetry(func(a durable.RetryAttempt) durable.RetryDecision {
			return durable.RetryDecision{Retry: true, Delay: time.Second, Pause: true}
		}))
	return "", nil
}

func main() { durable.Start(handler) }
