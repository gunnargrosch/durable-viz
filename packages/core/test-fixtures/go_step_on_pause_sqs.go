package main

import (
	"context"

	"github.com/aws/aws-durable-execution-sdk-go/durable"
)

func handler(ctx durable.Context, _ any) (string, error) {
	return durable.Step(ctx, "charge-card",
		func(sc durable.StepContext) (string, error) { return "charged", nil },
		durable.WithOnPause(func(ctx context.Context, info durable.StepPauseInfo) error {
			return nil
		}),
	)
}

func main() { durable.Start(handler) }
