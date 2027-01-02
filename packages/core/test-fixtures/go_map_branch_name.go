package main

import "github.com/aws/aws-durable-execution-sdk-go/durable"

func handler(ctx durable.Context, items []string) (any, error) {
	if _, err := durable.Map(ctx, "reserve", items, func(ctx durable.Context, item string, index int) (string, error) {
		return durable.Step(ctx, "reserve-item", func(sc durable.StepContext) (string, error) { return item, nil })
	}); err != nil {
		return nil, err
	}
	return nil, nil
}

func main() {
	durable.Start(handler)
}
