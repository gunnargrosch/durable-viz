package main

import (
	"context"

	"github.com/aws/aws-durable-execution-sdk-go/durable"
)

func handler(ctx durable.Context, _ any) (string, error) {
	return durable.WaitForCallback(ctx, "approval",
		func(sc durable.StepContext, callbackID string) error { return nil },
		durable.WithSubmitterOnPause(func(ctx context.Context, info durable.StepPauseInfo) error { return nil }),
	)
}

func main() { durable.Start(handler) }
