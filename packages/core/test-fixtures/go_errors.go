package main

import (
	"errors"

	"github.com/aws/aws-durable-execution-sdk-go/durable"
)

func handler(ctx durable.Context, event OrderEvent) (OrderResult, error) {
	compensate := func() {
		durable.Step(ctx, "release-inventory", func(sc durable.StepContext) (bool, error) { return true, nil })
	}

	_, err := durable.Step(ctx, "reserve", func(sc durable.StepContext) (bool, error) { return true, nil })
	if err != nil {
		return OrderResult{}, err
	}

	_, err = durable.Step(ctx, "charge", func(sc durable.StepContext) (bool, error) { return true, nil })
	if err != nil {
		compensate()
		return OrderResult{Status: "failed"}, nil
	}

	approval, err := durable.WaitForCallback[string](ctx, "await-approval", func(cb durable.CallbackContext) error { return nil })
	if errors.Is(err, durable.ErrCallbackTimeout) {
		durable.Step(ctx, "escalate", func(sc durable.StepContext) (bool, error) { return true, nil })
	} else if err != nil {
		return OrderResult{}, err
	}

	switch approval {
	case "approved":
		durable.Step(ctx, "ship", func(sc durable.StepContext) (bool, error) { return true, nil })
	case "rejected":
		durable.Step(ctx, "refund", func(sc durable.StepContext) (bool, error) { return true, nil })
		return OrderResult{Status: "rejected"}, nil
	default:
		durable.Step(ctx, "review", func(sc durable.StepContext) (bool, error) { return true, nil })
	}

	durable.Step(ctx, "close", func(sc durable.StepContext) (bool, error) { return true, nil })
	return OrderResult{Status: "ok"}, nil
}

func main() {
	durable.Start(handler)
}
