package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

func handler(ctx durable.Context, event OrderEvent) (OrderResult, error) {
	durable.Step(ctx, "load", func(sc durable.StepContext) (bool, error) { return true, nil })

	if event.Vip {
		durable.Step(ctx, "vip", func(sc durable.StepContext) (bool, error) { return true, nil })
	} else {
		durable.Step(ctx, "reject", func(sc durable.StepContext) (bool, error) { return true, nil })
		return OrderResult{Status: "rejected"}, nil
	}

	if event.Urgent {
		durable.Step(ctx, "rush", func(sc durable.StepContext) (bool, error) { return true, nil })
	} else {
		return OrderResult{Status: "skipped"}, nil
	}

	durable.Step(ctx, "finish", func(sc durable.StepContext) (bool, error) { return true, nil })
	return OrderResult{Status: "ok"}, nil
}

func main() {
	durable.Start(handler)
}
