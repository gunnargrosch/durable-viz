package main

import (
	"github.com/aws/aws-durable-execution-sdk-go/durable"
	"github.com/samber/lo"
)

type Job struct {
	Items []string
}

// A loop written on one line.
func oneLine(ctx durable.Context, job Job) (string, error) {
	for _, item := range job.Items { durable.Step(ctx, "each", func(sc durable.StepContext) (string, error) { return item, nil }) }
	return durable.Step(ctx, "finish", func(sc durable.StepContext) (string, error) { return "f", nil })
}

// A ForEach callback is a loop over its items, and a return in it ends the iteration.
func forEachCallback(ctx durable.Context, job Job) (string, error) {
	lo.ForEach(job.Items, func(item string, _ int) {
		if item == "" {
			return
		}
		durable.Step(ctx, "each", func(sc durable.StepContext) (string, error) { return item, nil })
	})
	return durable.Step(ctx, "finish", func(sc durable.StepContext) (string, error) { return "f", nil })
}

func main() { durable.Start(oneLine) }
