package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

func handler(ctx durable.Context, event OrderEvent) (OrderResult, error) {
	durable.Step(ctx, "load", func(sc durable.StepContext) (bool, error) { return true, nil })

	if event.Skip {
		return OrderResult{Status: "skipped"}, nil
	}

	durable.Step(ctx, "finish", func(sc durable.StepContext) (bool, error) { return true, nil })
	return OrderResult{Status: "ok"}, nil
}

func main() {
	durable.Start(handler)
}
