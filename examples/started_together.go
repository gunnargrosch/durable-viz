// Operations started one after another and awaited later, which run at the same time and are
// drawn side by side as "started together". With fail set, the started step fails.
package main

import (
	"errors"
	"time"

	"github.com/aws/aws-durable-execution-sdk-go/durable"
)

type Input struct {
	Fail bool `json:"fail"`
}

func handler(ctx durable.Context, input Input) (any, error) {
	// A step, a wait and a child context start one after another, before any of them is awaited.
	charge := durable.StepAsync(ctx, "charge-card", func(sc durable.StepContext) (string, error) {
		if input.Fail {
			return "", errors.New("card declined")
		}
		return "charged", nil
	}, durable.WithRetry(durable.NoRetry()))
	coolDown := durable.WaitAsync(ctx, "cool-down", 3*time.Second)
	inventory := durable.RunInChildContextAsync(ctx, "inventory", func(c durable.Context) (string, error) {
		return durable.Step(c, "reserve-items", func(sc durable.StepContext) (string, error) { return "reserved", nil })
	})

	if _, err := coolDown.Result(ctx); err != nil {
		return nil, err
	}
	reserved, err := inventory.Result(ctx)
	if err != nil {
		return nil, err
	}
	charged, err := charge.Result(ctx)
	if err != nil {
		return nil, err
	}

	return durable.Step(ctx, "ship", func(sc durable.StepContext) (string, error) {
		return charged + " " + reserved, nil
	})
}

func main() {
	durable.Start(handler)
}
