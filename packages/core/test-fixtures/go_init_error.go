package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

func handler(ctx durable.Context, event Event) (string, error) {
	durable.Step(ctx, "load", func(sc durable.StepContext) (string, error) { return "x", nil })
	if err := validate(event); err != nil {
		durable.Step(ctx, "notify-invalid", func(sc durable.StepContext) (string, error) { return "x", nil })
		return "", err
	}
	durable.Step(ctx, "save", func(sc durable.StepContext) (string, error) { return "x", nil })
	return "ok", nil
}

func main() { durable.Start(handler) }
